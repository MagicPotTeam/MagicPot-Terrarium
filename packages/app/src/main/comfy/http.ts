import { Config } from '@shared/config/config'
import { ComfyHistoryResp, ComfyQueueResp, FileItem, ObjectInfoMap } from '@shared/comfy/types'
import { getConfig } from '../config/config'
import { WebSocket } from 'ws'
import { CustomNodeInfo, FreeMemoryReq, PostPromptReq, PostPromptResp } from '@shared/api/svcComfy'
import { NewComfyPostError } from './error'
import { ComfyHttpStatusError } from './comfyTransientErrors'
import { JsonDict } from '@shared/utils/utilTypes'
import { BuildEnv } from '@shared/config/buildEnv'
import { getBuildEnv } from '../config/buildEnv'
import { ConfigUtils } from '@shared/config/configUtils'
import path from 'path'
import {
  COMFY_BATCH_OBJECT_INFO_TIMEOUT_MS,
  createComfyJsonPostInit,
  resolvePromptAdmission,
  waitForPromptAdmission
} from './batchHttp'
import type { ComfyPromptQueue } from './batchHttp'
import type { KeySendAllowance } from './llmKeyConsent'
import { modelKeyGuard } from './llmKeyGuard'
import { cleanOutputBytes, cleanOutputResponse, mimeTypeOf, scrubKeys } from './llmKeyOutput'

export const COMFY_PROCESS_TRANSPORT_CLIENT_ID = `magicpot-main-${process.pid}`

/**
 * Per-request time limits for the main ComfyUI client. A limit rejects with a
 * DOMException named 'TimeoutError' (AbortSignal.timeout), never 'AbortError',
 * so a stalled server is never mistaken for a user cancellation.
 * upload(), view() and viewResponse() deliberately have no fixed total limit:
 * large uploads and video downloads over slow tunnels may legitimately take minutes.
 */
export const COMFY_HTTP_TIMEOUTS_MS = {
  /** Small JSON reads and writes: /history, /queue GET, /free, /view_metadata. */
  json: 30_000,
  /** Control calls that are already fire-and-forget: /interrupt and /queue delete. */
  control: 10_000,
  /** ComfyUI validates the whole graph before it answers a /prompt POST. */
  prompt: 60_000,
  /** /object_info and /customnode/installed can be multi-megabyte on large installs. */
  objectInfo: COMFY_BATCH_OBJECT_INFO_TIMEOUT_MS
} as const

/** The only model folder whose safetensors metadata the renderer may read through main. */
const COMFY_LORA_METADATA_FOLDER = 'loras'

const hasControlCharacter = (value: string): boolean =>
  Array.from(value).some((character) => {
    const code = character.charCodeAt(0)
    return code <= 0x1f || code === 0x7f
  })

/** Combine the caller's signal with a per-request time limit. */
function withRequestTimeout(
  callerSignal: AbortSignal | null | undefined,
  timeoutMs: number | undefined
): AbortSignal | undefined {
  if (!timeoutMs) return callerSignal ?? undefined
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  return callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal
}

type ComfyHttpCliOptions = {
  clientId?: string
  /** Override the configured origin when a task is assigned to an instance pool member. */
  baseUrl?: string
}

function normalizeComfyHttpClientId(clientId: string | null | undefined): string {
  return String(clientId || '').trim()
}

/**
 * ComfyUI HTTP API 客户端
 */
export class ComfyHttpCli {
  private clientId: string
  private baseUrlOverride?: string
  private configUtils: ConfigUtils
  constructor(
    private config: Config = getConfig(),
    private buildEnv: BuildEnv = getBuildEnv(),
    options: ComfyHttpCliOptions = {}
  ) {
    this.clientId =
      normalizeComfyHttpClientId(options.clientId) || COMFY_PROCESS_TRANSPORT_CLIENT_ID
    this.baseUrlOverride = options.baseUrl?.trim() || undefined
    this.configUtils = new ConfigUtils(this.config, this.buildEnv, path)
  }

  /** The address it sends to, as it is judged where model keys are concerned. */
  get address(): string {
    return this.host()
  }

  private host(): string {
    const configuredOrigin = this.baseUrlOverride || this.configUtils.getComfyUIOrigin()
    let origin: URL
    try {
      origin = new URL(configuredOrigin)
    } catch {
      throw new Error('Invalid ComfyUI base URL')
    }
    if (
      (origin.protocol !== 'http:' && origin.protocol !== 'https:') ||
      origin.username ||
      origin.password
    ) {
      throw new Error('Invalid ComfyUI base URL')
    }
    if (!origin.pathname.endsWith('/')) {
      origin.pathname += '/'
    }
    return origin.href
  }

  private url(pathname: string): string {
    return new URL(pathname.replace(/^\/+/, ''), this.host()).href
  }

  private request(path: string, init?: RequestInit, timeoutMs?: number): Promise<Response> {
    const signal = withRequestTimeout(init?.signal, timeoutMs)
    return fetch(this.url(path), {
      ...(init ?? {}),
      ...(signal ? { signal } : {}),
      redirect: 'manual'
    })
  }

  /** @deprecated ComfyUI endpoints are no longer selected by a mode flag. */
  isRemoteComfyUI(): boolean {
    return false
  }

  private async get<RESP>(path: string, signal?: AbortSignal, timeoutMs?: number): Promise<RESP> {
    const response = await this.request(path, signal ? { signal } : undefined, timeoutMs)
    if (!response.ok) {
      throw new ComfyHttpStatusError(response.status)
    }
    return response.json() as Promise<RESP>
  }

  private async getBinary(path: string): Promise<Uint8Array> {
    const response = await this.request(path)
    if (!response.ok) {
      throw new ComfyHttpStatusError(response.status)
    }
    return new Uint8Array(await response.arrayBuffer())
  }

  private async throwPostError(response: Response): Promise<never> {
    let data: JsonDict
    try {
      data = await response.json()
    } catch (error) {
      throw new Error(`HTTP error! status: ${response.status}, message: ${error}`)
    }
    throw NewComfyPostError(response.status, data)
  }

  private async post<REQ, RESP>(
    path: string,
    payload: REQ,
    parseResponse = true,
    timeoutMs?: number
  ): Promise<RESP> {
    const response = await this.request(path, createComfyJsonPostInit(payload), timeoutMs)
    if (!response.ok) {
      await this.throwPostError(response)
    }
    return (parseResponse ? await response.json() : undefined) as RESP
  }

  private async postNoContent<REQ>(path: string, payload: REQ, timeoutMs?: number): Promise<void> {
    await this.post<REQ, void>(path, payload, false, timeoutMs)
  }

  async installed(signal?: AbortSignal): Promise<Record<string, CustomNodeInfo>> {
    return this.get<Record<string, CustomNodeInfo>>(
      '/customnode/installed',
      signal,
      COMFY_HTTP_TIMEOUTS_MS.objectInfo
    )
  }

  async objectInfo(signal?: AbortSignal): Promise<ObjectInfoMap> {
    return this.get<ObjectInfoMap>('/object_info', signal, COMFY_HTTP_TIMEOUTS_MS.objectInfo)
  }

  async prompt(req: PostPromptReq & { keySend?: KeySendAllowance }): Promise<PostPromptResp> {
    // A timeout here leaves the outcome unknown; the task queue resolves it through
    // the admission check and never submits the prompt a second time.
    // Model keys leave as passphrases of the relay; the caller's workflow keeps them.
    const response = await modelKeyGuard.submit({
      workflow: req.prompt,
      comfyBaseUrl: this.host(),
      keySend: req.keySend,
      promptId: req.prompt_id || undefined,
      send: (workflow) =>
        this.post(
          '/prompt',
          {
            prompt: workflow,
            client_id: req.client_id,
            extra_data: req.extra_data,
            ...(req.prompt_id ? { prompt_id: req.prompt_id } : {})
          },
          true,
          COMFY_HTTP_TIMEOUTS_MS.prompt
        ),
      idOf: (sent) => (sent as { prompt_id?: string } | null)?.prompt_id
    })
    if (!response || typeof response !== 'object' || !('prompt_id' in response)) {
      throw new Error(`prompt_id is null: ${JSON.stringify(response)}`)
    }
    if (typeof response.prompt_id !== 'string') {
      throw new Error(`prompt_id is not a string: ${response.prompt_id}`)
    }
    return response as { prompt_id: string }
  }

  async history(promptId: string, signal?: AbortSignal): Promise<ComfyHistoryResp> {
    return scrubKeys(
      await this.get<ComfyHistoryResp>(`/history/${promptId}`, signal, COMFY_HTTP_TIMEOUTS_MS.json)
    )
  }

  async promptAdmission(
    promptId: string,
    signal?: AbortSignal,
    clientId?: string
  ): Promise<{ admitted: boolean; promptId: string }> {
    const history = await this.history(promptId, signal)
    const queue = await this.get<ComfyPromptQueue>('/queue', signal, COMFY_HTTP_TIMEOUTS_MS.json)
    return resolvePromptAdmission(promptId, history, queue, clientId)
  }

  async waitForPromptAdmission(
    promptId: string,
    signal?: AbortSignal,
    timeoutMs = 5_000,
    clientId?: string
  ): Promise<{ admitted: boolean; promptId: string }> {
    return waitForPromptAdmission(
      () => this.promptAdmission(promptId, signal, clientId),
      promptId,
      signal,
      timeoutMs,
      'ComfyUI request cancelled'
    )
  }

  private async upload(
    path: '/upload/image' | '/upload/mask',
    fileItem: FileItem,
    image: Uint8Array,
    originalRef?: FileItem
  ): Promise<FileItem> {
    if (!fileItem.filename) {
      throw new Error('filename is required')
    }
    const formData = new FormData()
    // FormData 会自动生成 multipart boundary，但每个文件的 Content-Type 需要正确设置
    formData.append('image', new Blob([image as BlobPart]), fileItem.filename)
    originalRef && formData.append('original_ref', JSON.stringify(originalRef))
    fileItem.type && formData.append('type', fileItem.type)
    fileItem.subfolder && formData.append('subfolder', fileItem.subfolder)

    const response = await this.request(path, {
      method: 'POST',
      body: formData
    })
    if (!response.ok) {
      try {
        const data = await response.text()
        throw new Error(`HTTP error! status: ${response.status}, message: ${data}`)
      } catch (error) {
        throw new Error(`HTTP error! status: ${response.status}, message: ${error}`)
      }
    }
    const data = (await response.json()) as { name?: string; subfolder?: string; type?: string }
    return {
      filename: data.name,
      subfolder: data.subfolder,
      type: data.type
    }
  }

  async uploadImage(fileItem: FileItem, image: Uint8Array): Promise<FileItem> {
    return this.upload('/upload/image', fileItem, image)
  }

  async uploadMask(
    fileItem: FileItem,
    mask: Uint8Array,
    original_ref: FileItem
  ): Promise<FileItem> {
    return this.upload('/upload/mask', fileItem, mask, original_ref)
  }

  async view(meta: FileItem): Promise<Uint8Array> {
    const params = new URLSearchParams({
      filename: meta.filename ?? '',
      subfolder: meta.subfolder ?? '',
      type: meta.type ?? ''
    })
    return cleanOutputBytes(
      await this.getBinary(`/view?${params.toString()}`),
      mimeTypeOf(meta.filename),
      meta.filename ?? ''
    )
  }

  async viewResponse(meta: FileItem, signal?: AbortSignal): Promise<Response> {
    const params = new URLSearchParams({
      filename: meta.filename ?? '',
      subfolder: meta.subfolder ?? '',
      type: meta.type ?? ''
    })
    const response = await fetch(this.url(`/view?${params.toString()}`), {
      signal,
      redirect: 'manual'
    })
    return cleanOutputResponse(response, meta.filename ?? '')
  }

  /**
   * Read the safetensors metadata of a LoRA through ComfyUI's /view_metadata/loras.
   * The folder is fixed here so the renderer can only ask about LoRA files.
   * @returns the parsed metadata object, or null when ComfyUI has none or cannot be reached
   */
  async viewLoraMetadata(filename: string): Promise<JsonDict | null> {
    if (typeof filename !== 'string' || !filename || hasControlCharacter(filename)) {
      return null
    }
    const params = new URLSearchParams({ filename })
    try {
      const response = await this.request(
        `/view_metadata/${COMFY_LORA_METADATA_FOLDER}?${params.toString()}`,
        undefined,
        COMFY_HTTP_TIMEOUTS_MS.json
      )
      if (!response.ok) {
        return null
      }
      const metadata: unknown = await response.json()
      return metadata && typeof metadata === 'object' && !Array.isArray(metadata)
        ? (metadata as JsonDict)
        : null
    } catch {
      return null
    }
  }

  connect(): WebSocket {
    const host = this.host()
    const urlObj = new URL('ws', host)
    urlObj.searchParams.set('clientId', this.clientId)
    const schema = urlObj.protocol === 'https:' ? 'wss:' : 'ws:'
    urlObj.protocol = schema
    const url = urlObj.href
    // Some remote ComfyUI reverse proxies accept the websocket handshake but
    // immediately close connections that negotiate permessage-deflate.
    return new WebSocket(url, {
      perMessageDeflate: false
    })
  }

  /////////////////
  // 以下为 pysssss 相关接口
  // 可能作为付费，需拆分
  /////////////////
  async listImages(type: 'loras' | 'checkpoints'): Promise<Record<string, string>> {
    return this.get<Record<string, string>>(`/pysssss/images/${type}`)
  }

  async viewImage(name: string): Promise<Uint8Array> {
    name = encodeURIComponent(name)
    return cleanOutputBytes(await this.getBinary(`/pysssss/view/${name}`), mimeTypeOf(name), name)
  }

  /**
   * 获取 ComfyUI 队列状态
   */
  async getQueue(signal?: AbortSignal): Promise<ComfyQueueResp> {
    return this.get<ComfyQueueResp>('/queue', signal, COMFY_HTTP_TIMEOUTS_MS.json)
  }

  /**
   * 取消队列中的任务（从等待队列中删除）
   * @param promptId 要取消的 prompt_id
   */
  async cancel(promptId: string): Promise<void> {
    await this.postNoContent(
      '/queue',
      {
        delete: [promptId]
      },
      COMFY_HTTP_TIMEOUTS_MS.control
    )
  }

  /**
   * 中断当前正在执行的任务
   */
  async interrupt(): Promise<void> {
    await this.postNoContent('/interrupt', {}, COMFY_HTTP_TIMEOUTS_MS.control)
  }

  /**
   * Ask ComfyUI to unload cached models and release execution memory.
   */
  async freeMemory(req: FreeMemoryReq = {}): Promise<void> {
    await this.postNoContent(
      '/free',
      {
        unload_models: req.unload_models ?? true,
        free_memory: req.free_memory ?? true
      },
      COMFY_HTTP_TIMEOUTS_MS.json
    )
  }
}
