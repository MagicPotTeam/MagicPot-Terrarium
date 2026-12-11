import crypto from 'node:crypto'
import type { ChatAttachment, FetchImpl, LLMChatResult } from '@shared/llm'
import { validateProviderBaseUrl } from '@shared/llm/providerEndpointPolicy'
import { normalizeOpenAIImageGenerationSize } from '@shared/llm/openaiResponses'
import {
  OpenAIRequestControl,
  OPENAI_IMAGE_DEADLINE_MS,
  OPENAI_IMAGE_JSON_MAX_BYTES,
  OPENAI_ERROR_MAX_BYTES
} from '@shared/llm/openaiRequestControl'
import { imageCooldownScope, type ImageModelCooldown } from './codexImageModelCooldownStore'
import { ensureCodexCliAuthTokens, forceRefreshCodexCliAuthTokens } from './codexOAuth'
import {
  createCodexOAuthGovernorIdentity,
  createCLIProxyGovernorIdentity,
  runWithCodexRequestGovernor
} from './codexRequestGovernor'

const CODEX_IMAGES_BASE = 'https://chatgpt.com/backend-api/codex'
// Process-local admission, shared by generator instances. One logical still request
// owns the whole candidate chain; a busy newest model is never a reason to try an older one.
const flights = new Set<string>()
const MAX_EDIT_IMAGES = 5
const MAX_EDIT_IMAGE_BYTES = 20 * 1024 * 1024
const MAX_RESULT_IMAGE_BYTES = 64 * 1024 * 1024
const MIME: Record<string, string> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif'
}

/** Protocol selection is explicit: never infer Codex JSON from a public Images profile. */
export type CodexImageAuth =
  { mode: 'oauth' } | { mode: 'api-key'; baseUrl: string; apiKey: string }
export type CodexImageOptions = {
  transparentBackground?: boolean
  gif?: { frameCount?: number; frameDurationMs?: number }
  /** "WIDTHxHEIGHT" within the gpt-image-2+ size rules; omitted or "auto" = backend default. */
  size?: string
  signal?: AbortSignal
  /** MAIN invocation liveness, never supplied by tool arguments. */
  assertLive?: () => void
}
type ClientOptions = {
  auth: CodexImageAuth
  /** Trusted caller capability; not a model-supplied option. */
  /** OpenAI-compatible /v1 Images uses multipart edits, not Codex JSON edits. */
  multipartEdits?: boolean
  cooldown?: ImageModelCooldown
  enableGif?: boolean
  fetchImpl?: FetchImpl
  timeoutMs?: number
}
// Above the largest fixed size (1536x1024) a requested resolution asks for high quality:
// "auto" quality tends to under-render detail at 2K/4K, which defeats the larger size.
const HIGH_QUALITY_MIN_PIXELS = 1536 * 1024
/** The newest image model; every request starts on it. */
export const CODEX_IMAGE_MODEL = 'gpt-image-2.6-sunburst'
/** gpt-image-2 and newer take flexible sizes. Older models only take these fixed sizes or "auto";
 * map a flexible size to the one with the nearest aspect ratio instead of failing. */
export function imageSizeForModel(model: string, size: string): string {
  if (model.startsWith('gpt-image-2') || size === 'auto') return size
  const [width, height] = size.split('x').map(Number)
  const ratio = width / height
  return ratio >= 1.25 ? '1536x1024' : ratio <= 0.8 ? '1024x1536' : '1024x1024'
}
const record = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const exactKeys = (value: Record<string, unknown>, keys: string[]): boolean =>
  Object.keys(value).every((key) => keys.includes(key))
const base64Bytes = (value: unknown, limit: number): number => {
  if (
    typeof value !== 'string' ||
    !value.length ||
    value.length % 4 !== 0 ||
    value.length > Math.ceil(limit / 3) * 4
  ) {
    throw new Error('Codex image data is invalid or exceeds its byte limit.')
  }
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0
  const end = value.length - padding
  // A repeated-group regex over multi-MiB image payloads can overflow V8's stack.
  // Validate the alphabet in one bounded linear pass, without decoding/copying it.
  // This is a transport check, not raster decoding or managed-artifact acceptance.
  for (let index = 0; index < end; index++) {
    const code = value.charCodeAt(index)
    if (!(
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      (code >= 48 && code <= 57) ||
      code === 43 ||
      code === 47
    )) {
      throw new Error('Codex image data is invalid.')
    }
  }
  const bytes = (value.length * 3) / 4 - padding
  if (!bytes || bytes > limit) {
    throw new Error('Codex image data is invalid or exceeds its byte limit.')
  }
  return bytes
}
// Some compatible gateways omit output_format. Inspect only a bounded header;
// the managed store still validates the full raster before publishing it.
function returnedFormat(value: string, declared: unknown): string {
  if (declared !== undefined) {
    if (typeof declared !== 'string' || !Object.hasOwn(MIME, declared))
      throw new Error('Codex Images returned an unsupported output format.')
    return declared
  }
  const head = Buffer.from(value.slice(0, 16), 'base64')
  if (head.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'png'
  if (head[0] === 255 && head[1] === 216 && head[2] === 255) return 'jpeg'
  if (
    head.subarray(0, 4).equals(Buffer.from('RIFF')) &&
    head.subarray(8, 12).equals(Buffer.from('WEBP'))
  )
    return 'webp'
  if (
    head.subarray(0, 6).equals(Buffer.from('GIF87a')) ||
    head.subarray(0, 6).equals(Buffer.from('GIF89a'))
  )
    return 'gif'
  throw new Error('Codex Images returned unrecognized raster bytes without an output format.')
}
const imageInput = (value: unknown): string => {
  if (typeof value !== 'string') {
    throw new Error('Codex image input must be an inline raster image or HTTPS URL.')
  }
  const data = /^data:image\/(png|jpeg|webp|gif);base64,([\s\S]*)$/u.exec(value)
  if (data) {
    base64Bytes(data[2], MAX_EDIT_IMAGE_BYTES)
    return value
  }
  try {
    const url = new URL(value)
    if (
      value.length <= 8192 &&
      url.protocol === 'https:' &&
      url.hostname &&
      !url.username &&
      !url.password &&
      !url.hash
    ) {
      return url.toString()
    }
  } catch {
    // Reject local paths, unparsed and non-HTTPS remote references.
  }
  throw new Error('Codex image input must be an inline raster image or HTTPS URL.')
}
const resolveAuth = (
  auth: CodexImageAuth,
  nativeImages: boolean
): { baseUrl: string; apiKey?: string } => {
  if (!record(auth)) {
    throw new Error('An explicit Codex image authentication mode is required.')
  }
  if (auth.mode === 'oauth' && exactKeys(auth, ['mode'])) return { baseUrl: CODEX_IMAGES_BASE }
  if (
    auth.mode !== 'api-key' ||
    !exactKeys(auth, ['mode', 'baseUrl', 'apiKey']) ||
    typeof auth.apiKey !== 'string' ||
    !auth.apiKey.trim() ||
    /[\r\n]/u.test(auth.apiKey) ||
    typeof auth.baseUrl !== 'string'
  ) {
    throw new Error(
      'Codex custom image backend requires its own base URL and API key; OAuth fallback is disabled.'
    )
  }
  const baseUrl = validateProviderBaseUrl(auth.baseUrl).replace(/\/+$/u, '')
  const parsed = new URL(baseUrl)
  if (
    (parsed.hostname.toLowerCase().replace(/\.$/u, '') === 'api.openai.com' &&
      !(nativeImages && baseUrl === 'https://api.openai.com/v1')) ||
    /\/(responses|chat\/completions|images(?:\/(?:edits|generations))?)$/iu.test(
      decodeURIComponent(parsed.pathname)
    )
  ) {
    throw new Error(
      'Codex JSON Images requires a Codex backend base URL, not a public Images or Responses endpoint.'
    )
  }
  return { baseUrl, apiKey: auth.apiKey.trim() }
}

/** Only a complete, unambiguous preflight rejection may advance the model.
 * Reject free-form/unknown details (including asynchronous/job envelopes) by default.
 * Compare compact JSON as well: JSON.parse alone silently accepts duplicate keys.
 */
function rejectedModel(response: Response, text: string, payload: unknown, model: string): boolean {
  if (
    ![400, 404].includes(response.status) ||
    response.redirected ||
    !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(
      response.headers.get('content-type') ?? ''
    ) ||
    !record(payload) ||
    !exactKeys(payload, ['error']) ||
    !record(payload.error)
  )
    return false
  for (const key of response.headers.keys()) {
    if (
      ![
        'content-type',
        'content-length',
        'content-encoding',
        'date',
        'server',
        'connection',
        'transfer-encoding',
        'vary',
        'cache-control',
        // Cross-origin response policy is not an acknowledgement of image work.
        'access-control-allow-origin',
        'access-control-allow-credentials',
        'access-control-expose-headers',
        'x-request-id',
        'x-codex-imagegen-request-id'
      ].includes(key)
    )
      return false
  }
  const vary = response.headers.get('vary')
  if (
    vary !== null &&
    !vary.split(',').every((field) => /^(?:accept-encoding|origin)$/i.test(field.trim()))
  )
    return false
  const encoding = response.headers.get('content-encoding')?.toLowerCase() ?? 'identity'
  if (!['identity', 'gzip', 'br', 'deflate'].includes(encoding)) return false
  const length = response.headers.get('content-length')
  if (
    length !== null &&
    (!/^[1-9]\d*$/.test(length) ||
      Number(length) > OPENAI_ERROR_MAX_BYTES ||
      response.headers.has('transfer-encoding'))
  )
    return false
  // Fetch has fully drained and decoded the body. Content-Length measures wire bytes, not decompressed JSON.
  if (length !== null && encoding === 'identity' && length !== String(Buffer.byteLength(text)))
    return false
  const e = payload.error
  if (
    !exactKeys(e, ['code', 'type', 'param', 'message']) ||
    !(e.code === 'model_not_found' || e.code === 'unsupported_model') ||
    !(e.type === undefined || e.type === 'invalid_request_error') ||
    !(e.param === undefined || e.param === null || e.param === 'model') ||
    !(
      e.message === undefined ||
      (typeof e.message === 'string' &&
        [
          'Model not found',
          'Unsupported model',
          `Model ${model} not found`,
          `The model \`${model}\` does not exist or you do not have access to it.`
        ].includes(e.message))
    )
  )
    return false
  return (
    text.replace(/"(?:[^"\\]|\\.)*"|\s+/gu, (token) => (token.startsWith('"') ? token : '')) ===
    JSON.stringify(payload)
  )
}

// MAIN-only proof that this invocation made no Images POST. Never wrap HTTP/provider errors in it.
export class ImageGenerationNotStarted extends Error {
  readonly retryBlocked = true
  constructor(reason: 'busy' | 'cooling') {
    super(
      reason === 'busy'
        ? 'Image generation is busy with another request; no request sent for this image.'
        : 'The image models are temporarily unavailable; no request sent for this image.'
    )
    this.name = 'ImageGenerationNotStarted'
  }
}

/** Reuses existing auth, bounded cancellation/deadline and duplicate governor.
 * No automatic capacity/transport retry; OAuth 401 permits one refresh/resend only.
 */
export class CodexImageClient {
  private readonly pendingAcceptance = new WeakMap<LLMChatResult, () => void>()

  // Trusted MAIN confirmation only; no callback, scope or revision on the result/IPC payload.
  acceptManagedResult(result: LLMChatResult): void {
    const accept = this.pendingAcceptance.get(result)
    this.pendingAcceptance.delete(result)
    try {
      accept?.()
    } catch {
      console.warn('[image_gen] Could not reset model cooldown after managed import.')
    }
  }

  constructor(private readonly options: ClientOptions) {}

  async generate(prompt: string, options: CodexImageOptions = {}): Promise<LLMChatResult> {
    return this.request('generations', prompt, undefined, options)
  }

  async edit(
    prompt: string,
    images: readonly string[],
    options: CodexImageOptions = {}
  ): Promise<LLMChatResult> {
    options.signal?.throwIfAborted()
    if (!Array.isArray(images) || images.length < 1 || images.length > MAX_EDIT_IMAGES) {
      throw new Error('Codex image edit takes 1 to 5 images.')
    }
    return this.request('edits', prompt, Array.from(images, imageInput), options)
  }

  private async request(
    operation: 'generations' | 'edits',
    prompt: string,
    images: string[] | undefined,
    options: CodexImageOptions
  ): Promise<LLMChatResult> {
    const signal = options.signal
    signal?.throwIfAborted()
    if (typeof prompt !== 'string' || !prompt.trim()) {
      throw new Error('Codex image prompt is required.')
    }
    if (
      options.transparentBackground !== undefined &&
      typeof options.transparentBackground !== 'boolean'
    ) {
      throw new Error('transparentBackground must be a boolean.')
    }
    const size =
      options.size === undefined ? 'auto' : normalizeOpenAIImageGenerationSize(options.size)
    if (!size) throw new Error('Image size must be WIDTHxHEIGHT or auto.')
    const [width, height] = size === 'auto' ? [0, 0] : size.split('x').map(Number)
    const auth = resolveAuth(this.options.auth, this.options.multipartEdits === true)
    const body: Record<string, unknown> = {
      ...(images ? { images: images.map((image_url) => ({ image_url })) } : {}),
      prompt: prompt.trim(),
      background: options.transparentBackground ? 'transparent' : 'opaque',
      model: CODEX_IMAGE_MODEL,
      quality: width * height > HIGH_QUALITY_MIN_PIXELS ? 'high' : 'auto',
      size
    }
    if (options.gif !== undefined) {
      if (this.options.enableGif !== true) {
        throw new Error('GIF output is not enabled for Codex Images.')
      }
      if (!record(options.gif) || !exactKeys(options.gif, ['frameCount', 'frameDurationMs'])) {
        throw new Error('Invalid Codex GIF controls.')
      }
      body.output_format = 'gif'
      for (const [key, field, low, high] of [
        ['frameCount', 'frame_count', 2, 16],
        ['frameDurationMs', 'frame_duration_ms', 20, 2000]
      ] as const) {
        const value = options.gif[key]
        if (value !== undefined) {
          if (
            typeof value !== 'number' ||
            !Number.isInteger(value) ||
            value < low ||
            value > high
          ) {
            throw new Error(`gif.${key} must be a whole number from ${low} to ${high}.`)
          }
          body[field] = value
        }
      }
    }
    // Detach before the first await; the serialized body is also reused on 401.
    const serializedBody = JSON.stringify(body)
    if (Buffer.byteLength(serializedBody, 'utf8') > OPENAI_IMAGE_JSON_MAX_BYTES) {
      throw new Error('Codex image request exceeds its byte limit.')
    }
    const endpoint = `${auth.baseUrl}/images/${operation}`
    const assertLive = options.assertLive
    const networkFetch = this.options.fetchImpl ?? globalThis.fetch.bind(globalThis)
    const scope =
      auth.apiKey &&
      this.options.multipartEdits &&
      /\/v1$/i.test(new URL(auth.baseUrl).pathname) &&
      !images &&
      !body.output_format
        ? await imageCooldownScope(auth.baseUrl, 'images-key', auth.apiKey, 'generations:still')
        : undefined
    const store = scope ? this.options.cooldown : undefined
    const control = new OpenAIRequestControl(
      async (input, init) => {
        init?.signal?.throwIfAborted()
        assertLive?.()
        return networkFetch(input, init)
      },
      signal,
      this.options.timeoutMs ?? OPENAI_IMAGE_DEADLINE_MS,
      scope
        ? {
            retainRawWork(drain, admitted) {
              if (flights.has(scope)) throw new ImageGenerationNotStarted('busy')
              flights.add(scope)
              // Caller abort/timeout is prompt. Keep the gate through any late fetch/read cleanup.
              void drain.then(() => {
                flights.delete(scope)
              })
              admitted()
            }
          }
        : undefined
    )
    const diagnostic: { phase: 'request' | 'receive' | 'decode' } = { phase: 'request' }
    let httpStatus: number | undefined
    let traceId: string | undefined
    try {
      control.check()
      let session = auth.apiKey ? undefined : await control.wait(ensureCodexCliAuthTokens())
      control.check()
      const credentials = new Set<string>()
      const retainCredentials = (): void => {
        for (const secret of [
          auth.apiKey,
          session?.accessToken,
          session?.refreshToken,
          session?.idToken
        ]) {
          if (secret) credentials.add(secret)
        }
      }
      retainCredentials()
      const redact = (text: string): string => {
        for (const secret of credentials) text = text.split(secret).join('[redacted]')
        return text
      }
      const identity = auth.apiKey
        ? createCLIProxyGovernorIdentity(auth.apiKey)
        : createCodexOAuthGovernorIdentity(session?.accountId)
      const account = session?.accountId
      // Installed openai/resources/images.d.ts ImageModel and ImageGenerateParams.model.
      // Exclude aliases and dated snapshots of already attempted models.
      // Newest (highest) model first: every request starts on CODEX_IMAGE_MODEL. Only a proven
      // refusal on a native /v1 still may step down. No older Codex JSON contract is documented.
      const models = store
        ? [CODEX_IMAGE_MODEL, 'gpt-image-2', 'gpt-image-1.5', 'gpt-image-1']
        : [CODEX_IMAGE_MODEL]
      return await runWithCodexRequestGovernor(
        { identity, endpoint, fingerprint: body },
        async () => {
          let lastRefusal: Error | undefined
          for (const model of models) {
            control.check()
            const probe = store?.probe(scope!, model)
            if (probe?.cooling) continue
            httpStatus = undefined
            const requestId = crypto.randomUUID()
            traceId = requestId
            const modelBody =
              model === body.model ? body : { ...body, model, size: imageSizeForModel(model, size) }
            let wireBody: BodyInit =
              model === body.model ? serializedBody : JSON.stringify(modelBody)
            if (images && this.options.multipartEdits) {
              const form = new FormData()
              for (const [key, value] of Object.entries(modelBody)) {
                if (key !== 'images') form.append(key, String(value))
              }
              for (const [index, image] of images.entries()) {
                // MAIN supplies preflighted inline pixels; never download an arbitrary URL.
                const match = /^data:(image\/(?:png|jpeg|webp));base64,([\s\S]+)$/u.exec(image)
                if (!match) throw new Error('Images API edits require inline PNG/JPEG/WebP inputs.')
                const blob = new Blob([Uint8Array.from(Buffer.from(match[2], 'base64'))], {
                  type: match[1]
                })
                form.append(
                  images.length === 1 ? 'image' : 'image[]',
                  blob,
                  `input-${index + 1}.${match[1] === 'image/jpeg' ? 'jpg' : match[1].slice(6)}`
                )
              }
              wireBody = form
            }
            const send = () =>
              control.fetch(endpoint, {
                method: 'POST',
                redirect: 'error',
                headers: {
                  ...(typeof wireBody === 'string' ? { 'Content-Type': 'application/json' } : {}),
                  Authorization: `Bearer ${auth.apiKey ?? session!.accessToken}`,
                  'Idempotency-Key': requestId,
                  ...(!auth.apiKey && session?.accountId
                    ? { 'chatgpt-account-id': session.accountId }
                    : {})
                },
                body: wireBody
              })
            let response = await send()
            if (response.status === 401 && !auth.apiKey) {
              // Caller cancellation must not wait for body cleanup or OAuth refresh.
              // Shared auth refresh can outlive this caller; no later image dispatch is allowed.
              try {
                void response.body?.cancel().catch(() => undefined)
              } catch {
                // Preserve response status.
              }
              control.check()
              assertLive?.()
              session = await control.wait(forceRefreshCodexCliAuthTokens())
              retainCredentials()
              control.check()
              assertLive?.()
              if (!account?.trim() || session.accountId !== account)
                throw new Error('Selected image account changed or cannot be verified; no resend.')
              response = await send()
            }
            httpStatus = response.status
            if (!response.ok) {
              let payload: unknown,
                text = ''
              try {
                text = await control.text(response, OPENAI_ERROR_MAX_BYTES, !store)
                payload = JSON.parse(text)
              } catch {
                control.check()
              }
              const detail = record(payload)
                ? ((record(payload.error) ? payload.error.message : undefined) ?? payload.detail)
                : undefined
              // Bounded provider text is still untrusted; redact known credentials before truncating.
              const message = typeof detail === 'string' ? redact(detail).slice(0, 1024) : ''
              const rawId = response.headers.get('x-codex-imagegen-request-id')
              const id = rawId ? redact(rawId).slice(0, 200) : undefined
              const failure = Object.assign(
                new Error(
                  `Codex image ${operation === 'edits' ? 'edit' : 'generation'} failed (HTTP ${response.status})${message ? `: ${message}` : ''}${id && /^[\w.-]{1,200}$/u.test(id) ? ` [imagegen request ${id}]` : ''}`
                ),
                { statusCode: response.status, retryBlocked: true }
              )
              if (!store || !rejectedModel(response, text, payload, model)) throw failure
              control.check()
              assertLive?.()
              try {
                store.rejected(scope!, model)
              } catch {
                throw failure
              }
              lastRefusal = failure
              continue
            }
            diagnostic.phase = 'receive'
            const data = await control.json(response, OPENAI_IMAGE_JSON_MAX_BYTES)
            diagnostic.phase = 'decode'
            control.check()
            if (
              !record(data) ||
              !Array.isArray(data.data) ||
              !data.data.length ||
              data.data.length > 16
            ) {
              throw new Error('Codex Images returned no image or an invalid image list.')
            }
            const attachments: ChatAttachment[] = data.data.map((item) => {
              if (!record(item)) throw new Error('Codex Images returned an invalid image.')
              const sizeBytes = base64Bytes(item.b64_json, MAX_RESULT_IMAGE_BYTES)
              const format = returnedFormat(item.b64_json as string, data.output_format)
              if ((format === 'gif') !== (body.output_format === 'gif'))
                throw new Error('Codex Images returned an unexpected animation format.')
              const mimeType = MIME[format]
              return {
                type: 'image',
                url: `data:${mimeType};base64,${item.b64_json}`,
                mimeType,
                sizeBytes,
                ...(typeof item.generation_id === 'string' && item.generation_id.length <= 512
                  ? { metadata: { generationId: item.generation_id } }
                  : {})
              }
            })
            control.check()
            assertLive?.()
            const result: LLMChatResult = {
              content: '',
              finishReason: 'stop',
              imageUrl: attachments[0].url,
              attachments
            }
            if (store && scope && probe?.revision != null) {
              const revision = probe.revision
              this.pendingAcceptance.set(result, () => store.succeeded(scope, model, revision))
            }
            return result
          }
          throw lastRefusal ?? new ImageGenerationNotStarted('cooling')
        }
      )
    } catch (error) {
      // Never turn a possibly charged/unknown outcome into an automatic capacity retry.
      if (error instanceof Error && error !== signal?.reason) {
        Object.assign(error, {
          retryBlocked: true,
          imageFailureStage:
            diagnostic.phase === 'receive' && error instanceof SyntaxError
              ? 'decode'
              : diagnostic.phase,
          imageHttpStatus: httpStatus,
          imageClientRequestId: traceId
        })
      }
      throw error
    } finally {
      control.dispose()
    }
  }
}
