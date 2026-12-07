import type { LLMModelUse } from '@shared/config/config'
import type {
  ChatMessage,
  OpenAIImageGenerationAction,
  OpenAIImageGenerationBackground,
  OpenAIImageGenerationOptions,
  OpenAIImageGenerationOutputFormat,
  OpenAIImageGenerationQuality
} from './types'
import { selectMessagesForImageHistoryPolicy } from './imageHistory'

type ResponsesInputContent =
  | { type: 'input_text'; text: string }
  | { type: 'output_text'; text: string }
  | { type: 'input_image'; image_url: string; detail?: 'low' }

export type OpenAIResponsesInputMessage = {
  role: 'user' | 'assistant'
  content: ResponsesInputContent[]
}

export type OpenAIResponsesImageAttachment = {
  url: string
  mimeType?: string
  fileName?: string
}

export type OpenAIResponsesImageGenerationTool = {
  type: 'image_generation'
  model?: string
  action?: OpenAIImageGenerationAction
  background?: OpenAIImageGenerationBackground
  output_format?: OpenAIImageGenerationOutputFormat
  quality?: OpenAIImageGenerationQuality
  size?: string
}

export type OpenAIResponsesCitation = {
  key: string
  label: string
}

export type OpenAIResponsesOutput = {
  citations: OpenAIResponsesCitation[]
  reasoning?: string
  text: string
  images: OpenAIResponsesImageAttachment[]
}

export type OpenAIResponsesImagePolicy = {
  maxImages: number
  maxDecodedBytesPerImage: number
  maxAggregateDecodedBytes: number
  maxPixelsPerImage: number
  maxRequestBodyBytes: number
}

export const DEFAULT_OPENAI_RESPONSES_IMAGE_POLICY: OpenAIResponsesImagePolicy = {
  maxImages: Infinity,
  maxDecodedBytesPerImage: Infinity,
  maxAggregateDecodedBytes: Infinity,
  maxPixelsPerImage: Infinity,
  maxRequestBodyBytes: Infinity
}

const supportedInputImageMimeTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

export const inspectOpenAIResponsesImageDataUrl = (
  value: string
): { mimeType: string; decodedBytes: number } | null => {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/]+={0,2})$/i.exec(value.trim())
  if (
    !match ||
    match[2].length % 4 !== 0 ||
    !supportedInputImageMimeTypes.has(match[1].toLowerCase())
  ) {
    return null
  }
  const padding = match[2].endsWith('==') ? 2 : match[2].endsWith('=') ? 1 : 0
  return {
    mimeType: match[1].toLowerCase(),
    decodedBytes: (match[2].length / 4) * 3 - padding
  }
}

// Count the complete provider-bound selection before inspecting/materializing any
// reference. A late count check can otherwise upload files before rejecting it.
export const assertOpenAIResponsesImageCount = (
  messages: readonly ChatMessage[],
  maxImages: number = DEFAULT_OPENAI_RESPONSES_IMAGE_POLICY.maxImages
): number => {
  if (maxImages !== Infinity && (!Number.isSafeInteger(maxImages) || maxImages < 0)) {
    throw new Error('Invalid image count limit.')
  }
  let imageCount = 0
  for (const message of messages) {
    for (const attachment of message.attachments || []) {
      if (attachment.type !== 'image') continue
      if (++imageCount > maxImages) {
        throw new Error(`Too many images; the limit is ${maxImages}.`)
      }
    }
  }
  return imageCount
}

export const validateOpenAIResponsesImages = (
  messages: ChatMessage[],
  policy: OpenAIResponsesImagePolicy = DEFAULT_OPENAI_RESPONSES_IMAGE_POLICY
): { imageCount: number; decodedBytes: number } => {
  const imageCount = assertOpenAIResponsesImageCount(messages, policy.maxImages)
  let decodedBytes = 0
  for (const message of messages) {
    for (const attachment of message.attachments || []) {
      if (attachment.type !== 'image') continue
      const inspected = inspectOpenAIResponsesImageDataUrl(attachment.url)
      if (!inspected && !/^https?:\/\/[^\s]+$/i.test(attachment.url.trim())) {
        throw new Error(OPENAI_RESPONSES_IMAGE_VALIDATION_ERROR)
      }
      const bytes = inspected?.decodedBytes || attachment.sizeBytes || 0
      if (bytes > policy.maxDecodedBytesPerImage) {
        throw new Error(`Image exceeds the ${policy.maxDecodedBytesPerImage}-byte decoded limit.`)
      }
      decodedBytes += bytes
      if (decodedBytes > policy.maxAggregateDecodedBytes) {
        throw new Error(
          `Images exceed the ${policy.maxAggregateDecodedBytes}-byte aggregate decoded limit.`
        )
      }
      const width = attachment.sourceWidth || attachment.media?.width
      const height = attachment.sourceHeight || attachment.media?.height
      if (width && height && width * height > policy.maxPixelsPerImage) {
        throw new Error(`Image dimensions exceed the ${policy.maxPixelsPerImage}-pixel limit.`)
      }
    }
  }
  return { imageCount, decodedBytes }
}

function utf8ByteLength(value: string): number {
  let bytes = 0
  for (let index = 0; index < value.length; index++) {
    const unit = value.charCodeAt(index)
    if (unit <= 0x7f) bytes += 1
    else if (unit <= 0x7ff) bytes += 2
    else if (
      unit >= 0xd800 &&
      unit <= 0xdbff &&
      index + 1 < value.length &&
      value.charCodeAt(index + 1) >= 0xdc00 &&
      value.charCodeAt(index + 1) <= 0xdfff
    ) {
      bytes += 4
      index++
    } else bytes += 3
  }
  return bytes
}

export const assertOpenAIResponsesRequestBodySize = (
  serializedBody: string,
  policy: OpenAIResponsesImagePolicy = DEFAULT_OPENAI_RESPONSES_IMAGE_POLICY
): void => {
  const bytes = utf8ByteLength(serializedBody)
  if (bytes > policy.maxRequestBodyBytes) {
    throw new Error(
      `OpenAI Responses request body exceeds the ${policy.maxRequestBodyBytes}-byte limit.`
    )
  }
}

const DEFAULT_IMAGE_ANALYSIS_PROMPT = 'Please analyze the attached image.'
const DEFAULT_FILE_ANALYSIS_PROMPT = 'Please analyze the attached files.'
const DEFAULT_MULTIMODAL_ANALYSIS_PROMPT = 'Please analyze the attached files and images.'
const DEFAULT_IMAGE_MIME_TYPE = 'image/png'
export const DEFAULT_RESPONSES_IMAGE_MODEL = 'gpt-image-2.6-sunburst'

const IMAGE_GENERATION_ACTIONS = new Set<OpenAIImageGenerationAction>(['auto', 'generate', 'edit'])
const IMAGE_GENERATION_BACKGROUNDS = new Set<OpenAIImageGenerationBackground>([
  'auto',
  'opaque',
  'transparent'
])
const IMAGE_GENERATION_OUTPUT_FORMATS = new Set<OpenAIImageGenerationOutputFormat>([
  'png',
  'webp',
  'jpeg'
])
const IMAGE_GENERATION_QUALITIES = new Set<OpenAIImageGenerationQuality>([
  'auto',
  'low',
  'medium',
  'high',
  'xhigh',
  'max'
])
const IMAGE_GENERATION_SIZE_PATTERN = /^([1-9]\d{0,4})x([1-9]\d{0,4})$/
const IMAGE_GENERATION_SIZE_STEP = 16
const IMAGE_GENERATION_MAX_DIMENSION = 3840
const IMAGE_GENERATION_MAX_ASPECT_RATIO = 3
const IMAGE_GENERATION_MIN_PIXEL_BUDGET = 1024 * 1024
const IMAGE_GENERATION_MAX_PIXEL_BUDGET = 3840 * 2160

const IMAGE_GENERATION_NEGATIVE_HINTS = [
  /提示词/,
  /\bprompt\b/i,
  /分析/,
  /描述/,
  /解释/,
  /\banaly[sz]e\b/i,
  /\bdescribe\b/i,
  /\bexplain\b/i,
  /\bocr\b/i,
  /\bcode\b/i,
  /代码/
]

const IMAGE_GENERATION_POSITIVE_HINTS = [
  /^\/(?:image|draw)\b/i,
  /^(?:直接)?(?:出图|画图|绘图)$/i,
  /(?:直接)?(?:出图|画图|绘图|生成图|生成图片)/,
  /\b(generate|create|draw|make|render|illustrate|design)\b[\s\S]{0,48}\b(image|picture|photo|art|illustration|poster|wallpaper|avatar|logo)\b/i,
  /\b(image|picture|photo|art|illustration|poster|wallpaper|avatar|logo)\b[\s\S]{0,48}\b(generate|create|draw|make|render|illustrate|design)\b/i,
  /(生成|画|出|做|绘制|创建)[\s\S]{0,24}(图|图片|照片|海报|壁纸|插画|头像|logo|封面)/,
  /(要|给我|帮我)[\s\S]{0,24}(图|图片|照片|海报|壁纸|插画|头像|logo|封面)/,
  /(美女图|壁纸|海报|插画|头像|封面)/
]

const normalizeImageGenerationEnum = <T extends string>(
  value: unknown,
  allowed: Set<T>
): T | undefined => {
  const normalized = String(value || '')
    .trim()
    .toLowerCase()
  return allowed.has(normalized as T) ? (normalized as T) : undefined
}

const normalizeOpenAIImageGenerationDimension = (value: unknown): number | undefined => {
  const dimension = Math.round(Number(value))
  if (!Number.isFinite(dimension) || dimension <= 0) {
    return undefined
  }

  return Math.min(
    IMAGE_GENERATION_MAX_DIMENSION,
    Math.max(
      IMAGE_GENERATION_SIZE_STEP,
      Math.round(dimension / IMAGE_GENERATION_SIZE_STEP) * IMAGE_GENERATION_SIZE_STEP
    )
  )
}

const normalizeOpenAIImageGenerationDimensions = (
  widthInput: unknown,
  heightInput: unknown
): { width: number; height: number } | undefined => {
  let width = normalizeOpenAIImageGenerationDimension(widthInput)
  let height = normalizeOpenAIImageGenerationDimension(heightInput)
  if (!width || !height) {
    return undefined
  }

  const minHeightForWidth =
    Math.ceil(width / IMAGE_GENERATION_MAX_ASPECT_RATIO / IMAGE_GENERATION_SIZE_STEP) *
    IMAGE_GENERATION_SIZE_STEP
  const minWidthForHeight =
    Math.ceil(height / IMAGE_GENERATION_MAX_ASPECT_RATIO / IMAGE_GENERATION_SIZE_STEP) *
    IMAGE_GENERATION_SIZE_STEP

  if (width / height > IMAGE_GENERATION_MAX_ASPECT_RATIO) {
    height = Math.min(IMAGE_GENERATION_MAX_DIMENSION, Math.max(height, minHeightForWidth))
  } else if (height / width > IMAGE_GENERATION_MAX_ASPECT_RATIO) {
    width = Math.min(IMAGE_GENERATION_MAX_DIMENSION, Math.max(width, minWidthForHeight))
  }

  const pixelCount = width * height
  if (pixelCount < IMAGE_GENERATION_MIN_PIXEL_BUDGET) {
    const scale = Math.sqrt(IMAGE_GENERATION_MIN_PIXEL_BUDGET / pixelCount)
    width = Math.min(
      IMAGE_GENERATION_MAX_DIMENSION,
      Math.ceil((width * scale) / IMAGE_GENERATION_SIZE_STEP) * IMAGE_GENERATION_SIZE_STEP
    )
    height = Math.min(
      IMAGE_GENERATION_MAX_DIMENSION,
      Math.ceil((height * scale) / IMAGE_GENERATION_SIZE_STEP) * IMAGE_GENERATION_SIZE_STEP
    )
  }

  const scaledPixelCount = width * height
  if (scaledPixelCount > IMAGE_GENERATION_MAX_PIXEL_BUDGET) {
    const scale = Math.sqrt(IMAGE_GENERATION_MAX_PIXEL_BUDGET / scaledPixelCount)
    width = Math.max(
      IMAGE_GENERATION_SIZE_STEP,
      Math.floor((width * scale) / IMAGE_GENERATION_SIZE_STEP) * IMAGE_GENERATION_SIZE_STEP
    )
    height = Math.max(
      IMAGE_GENERATION_SIZE_STEP,
      Math.floor((height * scale) / IMAGE_GENERATION_SIZE_STEP) * IMAGE_GENERATION_SIZE_STEP
    )
  }

  return { width, height }
}

export const normalizeOpenAIImageGenerationSize = (value?: string): string | undefined => {
  const normalized = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '')

  if (!normalized) {
    return undefined
  }
  if (normalized === 'auto') {
    return 'auto'
  }

  const match = normalized.match(IMAGE_GENERATION_SIZE_PATTERN)
  if (!match) {
    return undefined
  }

  const dimensions = normalizeOpenAIImageGenerationDimensions(match[1], match[2])
  return dimensions ? `${dimensions.width}x${dimensions.height}` : undefined
}

export const normalizeOpenAIImageGenerationOptions = (
  options?: OpenAIImageGenerationOptions
): OpenAIImageGenerationOptions | undefined => {
  if (!options || typeof options !== 'object') {
    return undefined
  }

  const action = normalizeImageGenerationEnum(options.action, IMAGE_GENERATION_ACTIONS)
  const model =
    typeof options.model === 'string' && options.model.trim() ? options.model.trim() : undefined
  const background = normalizeImageGenerationEnum(options.background, IMAGE_GENERATION_BACKGROUNDS)
  const outputFormat = normalizeImageGenerationEnum(
    options.outputFormat,
    IMAGE_GENERATION_OUTPUT_FORMATS
  )
  const quality = normalizeImageGenerationEnum(options.quality, IMAGE_GENERATION_QUALITIES)
  const enabled = options.enabled === true
  const size = normalizeOpenAIImageGenerationSize(options.size)

  const normalized: OpenAIImageGenerationOptions = {
    ...(action ? { action } : {}),
    ...(model ? { model } : {}),
    ...(background ? { background } : {}),
    ...(enabled ? { enabled } : {}),
    ...(outputFormat ? { outputFormat } : {}),
    ...(quality ? { quality } : {}),
    ...(size ? { size } : {})
  }

  return Object.keys(normalized).length > 0 ? normalized : undefined
}

const hasUserImageAttachment = (messages: ChatMessage[]): boolean =>
  messages.some(
    (message) =>
      message.role === 'user' &&
      (message.attachments || []).some((attachment) => attachment.type === 'image')
  )

const resolveReferenceImageGenerationSize = (messages: ChatMessage[]): string | undefined => {
  const latestUserImage = [...messages]
    .reverse()
    .flatMap((message) =>
      message.role === 'user'
        ? (message.attachments || []).filter((attachment) => attachment.type === 'image')
        : []
    )
    .find((attachment) => attachment.sourceWidth && attachment.sourceHeight)

  const dimensions = normalizeOpenAIImageGenerationDimensions(
    latestUserImage?.sourceWidth,
    latestUserImage?.sourceHeight
  )
  return dimensions ? `${dimensions.width}x${dimensions.height}` : undefined
}

export const buildOpenAIImageGenerationTool = (options: {
  messages: ChatMessage[]
  imageGenerationOptions?: OpenAIImageGenerationOptions
}): OpenAIResponsesImageGenerationTool => {
  const normalizedOptions = normalizeOpenAIImageGenerationOptions(options.imageGenerationOptions)
  const tool: OpenAIResponsesImageGenerationTool = {
    type: 'image_generation',
    model: normalizedOptions?.model || DEFAULT_RESPONSES_IMAGE_MODEL,
    action:
      normalizedOptions?.action || (hasUserImageAttachment(options.messages) ? 'auto' : 'generate')
  }
  const requestedSize = normalizedOptions?.size
  const referenceImageSize = resolveReferenceImageGenerationSize(options.messages)
  const resolvedSize =
    requestedSize && requestedSize !== 'auto'
      ? requestedSize
      : referenceImageSize || requestedSize || 'auto'

  if (normalizedOptions?.model) {
    tool.model = normalizedOptions.model
  }
  if (normalizedOptions?.outputFormat) {
    tool.output_format = normalizedOptions.outputFormat
  }
  if (resolvedSize) {
    tool.size = resolvedSize
  }
  if (normalizedOptions?.quality) {
    tool.quality = normalizedOptions.quality
  }
  if (normalizedOptions?.background) {
    tool.background = normalizedOptions.background
  }
  return tool
}

const extensionFromMimeType = (mimeType?: string): string => {
  switch ((mimeType || '').toLowerCase()) {
    case 'image/jpeg':
      return 'jpg'
    case 'image/webp':
      return 'webp'
    case 'image/gif':
      return 'gif'
    case 'image/svg+xml':
      return 'svg'
    default:
      return 'png'
  }
}

const normalizeImageMimeType = (value?: string): string => {
  const normalized = String(value || '')
    .trim()
    .toLowerCase()
  if (!normalized) {
    return DEFAULT_IMAGE_MIME_TYPE
  }

  if (normalized.startsWith('image/')) {
    return normalized
  }

  if (normalized === 'jpg') return 'image/jpeg'
  if (normalized === 'svg') return 'image/svg+xml'
  return `image/${normalized}`
}

const pushUniqueText = (parts: string[], value: unknown): void => {
  if (typeof value !== 'string') {
    return
  }

  const trimmed = value.trim()
  if (!trimmed) {
    return
  }

  if (!parts.includes(trimmed)) {
    parts.push(trimmed)
  }
}

const pushUniqueCitation = (citations: OpenAIResponsesCitation[], value: unknown): void => {
  if (!value || typeof value !== 'object') {
    return
  }

  const record = value as Record<string, unknown>
  const nestedUrlCitation =
    record.url_citation && typeof record.url_citation === 'object'
      ? (record.url_citation as Record<string, unknown>)
      : null
  const nestedFileCitation =
    record.file_citation && typeof record.file_citation === 'object'
      ? (record.file_citation as Record<string, unknown>)
      : null
  const type = String(record.type || '')
    .trim()
    .toLowerCase()
  const urlSource = nestedUrlCitation || record
  if (type === 'url_citation' || typeof urlSource.url === 'string') {
    const url = typeof urlSource.url === 'string' ? urlSource.url.trim() : ''
    if (!url) {
      return
    }

    const title = typeof urlSource.title === 'string' ? urlSource.title.trim() : ''
    const label = title ? `${title}: ${url}` : url
    if (!citations.some((citation) => citation.key === `url:${url}`)) {
      citations.push({
        key: `url:${url}`,
        label
      })
    }

    return
  }

  const fileSource = nestedFileCitation || record
  if (
    type === 'file_citation' ||
    typeof fileSource.file_id === 'string' ||
    typeof fileSource.filename === 'string'
  ) {
    const fileId = typeof fileSource.file_id === 'string' ? fileSource.file_id.trim() : ''
    const fileName = typeof fileSource.filename === 'string' ? fileSource.filename.trim() : ''
    const key = fileId || fileName
    if (!key) {
      return
    }

    if (!citations.some((citation) => citation.key === `file:${key}`)) {
      citations.push({
        key: `file:${key}`,
        label: fileName ? `File: ${fileName}` : `File: ${key}`
      })
    }
  }
}

const appendCitationText = (text: string, citations: OpenAIResponsesCitation[]): string => {
  if (!citations.length) {
    return text
  }

  const sourceLines = citations.map((citation) => `- ${citation.label}`)

  return [text.trim(), 'Sources:', ...sourceLines].filter(Boolean).join('\n')
}

export function buildDefaultOpenAIWebSearchTool(): Record<string, unknown> {
  let timezone = ''

  try {
    timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || ''
  } catch {
    timezone = ''
  }

  return {
    type: 'web_search',
    ...(timezone
      ? {
          user_location: {
            type: 'approximate',
            timezone
          }
        }
      : {})
  }
}

export function buildDefaultOpenAIResponsesInclude(options?: {
  includeFileSearchResults?: boolean
  includeWebSearchSources?: boolean
}): string[] {
  const include: string[] = []

  if (options?.includeWebSearchSources !== false) {
    include.push('web_search_call.action.sources')
  }

  if (options?.includeFileSearchResults) {
    include.push('file_search_call.results')
  }

  return include
}

const normalizeDataUrl = (
  value: string,
  fallbackMimeType?: string
): OpenAIResponsesImageAttachment => {
  if (value.startsWith('data:')) {
    const mimeMatch = value.match(/^data:([^;,]+)/i)
    const mimeType = normalizeImageMimeType(mimeMatch?.[1] || fallbackMimeType)
    return {
      url: value,
      mimeType,
      fileName: `openai-image.${extensionFromMimeType(mimeType)}`
    }
  }

  const mimeType = normalizeImageMimeType(fallbackMimeType)
  return {
    url: `data:${mimeType};base64,${value}`,
    mimeType,
    fileName: `openai-image.${extensionFromMimeType(mimeType)}`
  }
}

const pushImageAttachment = (
  images: OpenAIResponsesImageAttachment[],
  attachment: OpenAIResponsesImageAttachment | null
): void => {
  if (!attachment?.url) {
    return
  }

  if (!images.some((candidate) => candidate.url === attachment.url)) {
    images.push(attachment)
  }
}

const tryExtractImageAttachment = (value: unknown): OpenAIResponsesImageAttachment | null => {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) {
      return null
    }

    if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
      return {
        url: trimmed,
        mimeType: DEFAULT_IMAGE_MIME_TYPE,
        fileName: `openai-image.${extensionFromMimeType(DEFAULT_IMAGE_MIME_TYPE)}`
      }
    }

    if (trimmed.startsWith('data:')) {
      return normalizeDataUrl(trimmed)
    }

    return normalizeDataUrl(trimmed)
  }

  if (!value || typeof value !== 'object') {
    return null
  }

  const record = value as Record<string, unknown>
  const mimeType = normalizeImageMimeType(
    typeof record.mime_type === 'string'
      ? record.mime_type
      : typeof record.output_format === 'string'
        ? record.output_format
        : typeof record.format === 'string'
          ? record.format
          : undefined
  )

  if (typeof record.url === 'string' && record.url.trim()) {
    return {
      url: record.url.trim(),
      mimeType,
      fileName: `openai-image.${extensionFromMimeType(mimeType)}`
    }
  }

  if (typeof record.image_url === 'string' && record.image_url.trim()) {
    return {
      url: record.image_url.trim(),
      mimeType,
      fileName: `openai-image.${extensionFromMimeType(mimeType)}`
    }
  }

  if (typeof record.b64_json === 'string' && record.b64_json.trim()) {
    return normalizeDataUrl(record.b64_json.trim(), mimeType)
  }

  if (typeof record.partial_image_b64 === 'string' && record.partial_image_b64.trim()) {
    return normalizeDataUrl(record.partial_image_b64.trim(), mimeType)
  }

  if (typeof record.partial_image_b64_json === 'string' && record.partial_image_b64_json.trim()) {
    return normalizeDataUrl(record.partial_image_b64_json.trim(), mimeType)
  }

  if (typeof record.result === 'string' && record.result.trim()) {
    return normalizeDataUrl(record.result.trim(), mimeType)
  }

  return null
}

const collectOutput = (
  value: unknown,
  textParts: string[],
  reasoningParts: string[],
  images: OpenAIResponsesImageAttachment[],
  citations: OpenAIResponsesCitation[]
): void => {
  if (!value || typeof value !== 'object') {
    return
  }

  const record = value as Record<string, unknown>
  if (record.type === 'reasoning') {
    for (const parts of [record.summary, record.content]) {
      if (!Array.isArray(parts)) continue
      for (const part of parts) {
        if (part && typeof part === 'object' && typeof part.text === 'string' && part.text) {
          reasoningParts.push(part.text)
        }
      }
    }
    return // Raw reasoning items (including encrypted_content) remain available for tool replay only.
  }
  if (record.type === 'reasoning_text' || record.type === 'summary_text') return
  pushUniqueText(textParts, record.output_text)
  pushUniqueText(textParts, record.text)

  const recordType = String(record.type || '').toLowerCase()
  const directImage = tryExtractImageAttachment(record)
  if (directImage && recordType === 'image_generation_call') {
    pushImageAttachment(images, directImage)
  }

  if (String(record.type || '').toLowerCase() === 'web_search_call') {
    const action =
      record.action && typeof record.action === 'object'
        ? (record.action as Record<string, unknown>)
        : null
    const sources = Array.isArray(action?.sources) ? action.sources : []
    for (const source of sources) {
      pushUniqueCitation(citations, source)
    }
  }

  if (String(record.type || '').toLowerCase() === 'file_search_call') {
    const results = Array.isArray(record.results)
      ? record.results
      : Array.isArray(record.search_results)
        ? record.search_results
        : []
    for (const result of results) {
      pushUniqueCitation(citations, result)
    }
  }

  const content = Array.isArray(record.content) ? record.content : []
  for (const item of content) {
    if (!item || typeof item !== 'object') {
      continue
    }

    const itemRecord = item as Record<string, unknown>
    pushUniqueText(textParts, itemRecord.text)
    const annotations = Array.isArray(itemRecord.annotations) ? itemRecord.annotations : []
    for (const annotation of annotations) {
      pushUniqueCitation(citations, annotation)
    }

    const contentImage = tryExtractImageAttachment(itemRecord)
    if (
      contentImage &&
      (String(itemRecord.type || '').toLowerCase() === 'image_generation_call' ||
        itemRecord.type === undefined)
    ) {
      pushImageAttachment(images, contentImage)
    }
  }

  if (recordType === 'image_generation_call') {
    const result = record.result
    if (Array.isArray(result)) {
      for (const item of result) {
        pushImageAttachment(images, tryExtractImageAttachment(item))
      }
    } else {
      const resultImage = tryExtractImageAttachment(result)
      if (resultImage) {
        pushImageAttachment(images, resultImage)
      }
    }
  }
}

export const OPENAI_RESPONSES_IMAGE_URL_ERROR =
  'OpenAI Responses image attachments must use an HTTP(S) URL or a base64 data:image URL.'
const OPENAI_RESPONSES_IMAGE_VALIDATION_ERROR =
  'Images must be supported base64 data URLs or public HTTP(S) URLs.'

const assertOpenAIResponsesImageUrl = (value: string): string => {
  const normalized = value.trim()
  if (/^https?:\/\/[^\s]+$/i.test(normalized)) return normalized
  const dataUrlMatch = /^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/]+={0,2})$/i.exec(normalized)
  if (dataUrlMatch && dataUrlMatch[2].length % 4 === 0) return normalized
  throw new Error(OPENAI_RESPONSES_IMAGE_URL_ERROR)
}

export function buildOpenAIResponsesInput(
  messages: ChatMessage[],
  options?: { imageHistory?: 'all' | 'latest-user-turn' }
): OpenAIResponsesInputMessage[] {
  const input: OpenAIResponsesInputMessage[] = []
  const selectedMessages = selectMessagesForImageHistoryPolicy(messages, options?.imageHistory)
  // Count only images that will actually be sent. Any configured policy is
  // enforced by the owning request path before materialization/fetch.

  for (const message of selectedMessages) {
    if (message.role === 'system') {
      continue
    }

    if (message.role === 'user') {
      const content: OpenAIResponsesInputMessage['content'] = []
      const imageAttachments = (message.attachments || []).filter(
        (attachment) => attachment.type === 'image'
      )
      const fileAttachments = (message.attachments || []).filter(
        (attachment) => attachment.type === 'file'
      )

      if (message.content.trim()) {
        content.push({
          type: 'input_text',
          text: message.content
        })
      } else if (imageAttachments.length > 0 && fileAttachments.length > 0) {
        content.push({
          type: 'input_text',
          text: DEFAULT_MULTIMODAL_ANALYSIS_PROMPT
        })
      } else if (imageAttachments.length > 0) {
        content.push({
          type: 'input_text',
          text: DEFAULT_IMAGE_ANALYSIS_PROMPT
        })
      } else if (fileAttachments.length > 0) {
        content.push({
          type: 'input_text',
          text: DEFAULT_FILE_ANALYSIS_PROMPT
        })
      }

      for (const attachment of imageAttachments) {
        content.push({
          type: 'input_image',
          image_url: assertOpenAIResponsesImageUrl(attachment.url),
          ...(attachment.imageDetail === 'low' ? { detail: 'low' as const } : {})
        })
      }

      if (content.length > 0) {
        input.push({
          role: 'user',
          content
        })
      }
      continue
    }

    if (message.content.trim()) {
      input.push({
        role: 'assistant',
        content: [
          {
            type: 'output_text',
            text: message.content
          }
        ]
      })
    }

    // Responses does not accept input_image parts in assistant content. Keep the
    // original assistant turn intact and add a user reference block instead.
    const imageAttachments = (message.attachments || []).filter(
      (attachment) => attachment.type === 'image'
    )
    if (imageAttachments.length > 0) {
      input.push({
        role: 'user',
        content: [
          {
            type: 'input_text',
            text: 'Reference image(s) from the previous assistant response:'
          },
          ...imageAttachments.map((attachment) => ({
            type: 'input_image' as const,
            image_url: assertOpenAIResponsesImageUrl(attachment.url),
            ...(attachment.imageDetail === 'low' ? { detail: 'low' as const } : {})
          }))
        ]
      })
    }
  }

  return input
}

export function extractOpenAIResponsesOutput(payload: unknown): OpenAIResponsesOutput {
  const textParts: string[] = []
  const reasoningParts: string[] = []
  const images: OpenAIResponsesImageAttachment[] = []
  const citations: OpenAIResponsesCitation[] = []

  if (!payload || typeof payload !== 'object') {
    return { text: '', images, citations }
  }

  const record = payload as Record<string, unknown>
  collectOutput(record, textParts, reasoningParts, images, citations)

  const output = Array.isArray(record.output) ? record.output : []
  for (const item of output) {
    collectOutput(item, textParts, reasoningParts, images, citations)
  }

  return {
    citations,
    text: textParts.join('\n').trim(),
    ...(reasoningParts.length ? { reasoning: reasoningParts.join('\n') } : {}),
    images
  }
}

export function serializeOpenAIResponsesOutput(payload: unknown): string | null {
  return serializeExtractedOpenAIResponsesOutput(extractOpenAIResponsesOutput(payload))
}

export function serializeExtractedOpenAIResponsesOutput({
  text,
  images,
  citations
}: OpenAIResponsesOutput): string | null {
  const formattedText = appendCitationText(text, citations)

  if (!images.length) {
    return formattedText || null
  }

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  return JSON.stringify({
    content: formattedText,
    attachments: images.map((image, imageIndex) => {
      const extension =
        image.mimeType === 'image/jpeg'
          ? 'jpg'
          : image.mimeType?.replace(/^image\//, '') ||
            image.fileName?.match(/\.([^.]+)$/)?.[1] ||
            'png'
      return {
        type: 'image',
        url: image.url,
        ...(image.mimeType ? { mimeType: image.mimeType } : {}),
        fileName: `openai-image_${timestamp}_${imageIndex + 1}.${extension}`
      }
    })
  })
}

export function detectImageGenerationIntent(text: string): boolean {
  const normalized = text.trim()
  if (!normalized) {
    return false
  }

  if (IMAGE_GENERATION_NEGATIVE_HINTS.some((pattern) => pattern.test(normalized))) {
    return false
  }

  return IMAGE_GENERATION_POSITIVE_HINTS.some((pattern) => pattern.test(normalized))
}

export function shouldUseOpenAIImageGeneration(options: {
  messages: ChatMessage[]
  modelUse?: LLMModelUse
  imageGenerationOptions?: OpenAIImageGenerationOptions
  disableAutomaticImageGeneration?: boolean
}): boolean {
  if (options.modelUse === 'image') {
    return true
  }

  const explicitAction = normalizeOpenAIImageGenerationOptions(
    options.imageGenerationOptions
  )?.action
  if (options.imageGenerationOptions?.enabled === true) {
    return true
  }
  if (explicitAction === 'generate' || explicitAction === 'edit') {
    return true
  }

  // Ordinary Agent image_gen must reach its own formal approval, not a hosted
  // tool inferred from user text. Explicit legacy image requests remain separate.
  if (options.disableAutomaticImageGeneration) return false
  const lastUserMessage = [...options.messages].reverse().find((message) => message.role === 'user')

  if (!lastUserMessage) {
    return false
  }

  return detectImageGenerationIntent(lastUserMessage.content)
}
