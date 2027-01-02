// shared/config/config.ts

import type { StudioWorkspace } from '@shared/studioWorkspace'
import type { AgentSkillPreferenceRecord } from '@shared/api/agentThreadSkillSession'
import type { ProceduralSkillOptions, ProceduralSkillPackage } from '@shared/api/agentThreadSkill'
import type { JsonValue } from '@shared/utils/utilTypes'
import type { ComfyBatchProfile } from '@shared/api/svcComfyBatch'
import {
  DEFAULT_DUPLICATE_CHECK_SETTINGS,
  type DuplicateCheckSettings
} from '@shared/duplicateCheck/types'

export type LLMProvider = 'openai' | 'gemini' | 'claude' | 'ollama'
export type LLMDeployment = 'cloud' | 'local'
export type LLMModelUse = 'chat' | 'agent' | 'multimodal' | 'vision' | 'ocr' | 'image'
export type LLMProviderOption = LLMProvider | 'default'
export type LLMModelUseOption = LLMModelUse | 'default'
export type LLMProfileAuthMode = string
export type LLMOpenAIApiMode = 'auto' | 'responses' | 'chat-completions' | 'images'
export type LLMProfileCallType = 'api' | (string & {})
export type TaggerProviderId = 'wdtagger' | 'cl_tagger' | 'paddle_ocr'
export type TaggerProviderOption = TaggerProviderId | 'default'
export type TaggerRuntimeCacheScope = 'profile' | 'provider' | 'endpoint'
export type TaggerRuntimeCacheScopeOption = TaggerRuntimeCacheScope | 'default'

export type LLMProxyAccessTokenEntry = {
  id: string
  label: string
  token: string
  resource_scope?: string
}

export type LLMAPIProfile = {
  id: string
  model_name: string
  base_url: string
  api_key: string
  request_timeout_ms?: number
  call_type?: LLMProfileCallType
  auth_mode?: LLMProfileAuthMode
  auth_account_email?: string
  auth_connected_at?: string
  codex_fast_mode?: boolean
  /** Explicit Agent image_gen backend link; absence uses only an eligible selected text profile itself. Never inferred or followed transitively. */
  codex_image_profile_id?: string
  context_window_tokens?: number
  context_budget_tokens?: number
  /** Only enable when the provider request path actually consumes and returns a continuation id/url. */
  supports_session_continuation?: boolean
  supportsSessionContinuation?: boolean
  /** Provider/profile-declared maximum number of input images for the selected route. Omitted means unlimited/unknown, never inferred from a model name. */
  max_input_images?: number
  /** Camel-case wire alias accepted from remote profile discovery. */
  maxInputImages?: number
  /** Provider/profile-declared Responses image policy, when finite. */
  max_images?: number
  maxImages?: number
  provider?: LLMProviderOption
  deployment?: LLMDeployment
  model_use?: LLMModelUseOption
  /** Optional explicit OpenAI-compatible request API mode. */
  api_mode?: LLMOpenAIApiMode
  attachment_transports?: string[]
  preferred_attachment_transport?: string
  backup_api_keys?: string[]
  is_ollama?: boolean
  is_vision_model?: boolean
  is_ocr_model?: boolean
  tagger_provider?: TaggerProviderOption
  tagger_endpoint?: string
  tagger_runtime_cache_scope?: TaggerRuntimeCacheScopeOption
}

export type CustomSkillType = 'normal' | 'agent'

export type CustomSkillInstructions = {
  systemPrompt?: string
  userPrompt?: string
}

export type SkillReferenceAttachment = {
  type: 'image' | 'file'
  url: string
  mimeType?: string
  fileName?: string
  relativePath?: string
  sizeBytes?: number
  sourceWidth?: number
  sourceHeight?: number
}

export type CustomSkillExecutionMode = 'inherit' | 'isolated'
export type CustomSkillOutputMode =
  'default' | 'text' | 'image' | 'video' | 'model3d' | 'chat' | 'sidecar' | 'structured'
export type CustomSkillFallbackStrategy = 'default' | 'smaller-batches' | 'single-file'
export type CustomSkillContextMessageLimit = 0 | 3 | 5 | 10 | 'all'
export type CustomSkillOutputSchema = JsonValue

export type CustomSkillExecutionPolicy = {
  mode?: CustomSkillExecutionMode
  allowHistory?: boolean
  outputMode?: CustomSkillOutputMode
  fallbackStrategy?: CustomSkillFallbackStrategy
  persistSessionUrl?: boolean
  contextMessageLimit?: CustomSkillContextMessageLimit
}

export const CUSTOM_SKILL_CONTEXT_MESSAGE_LIMIT_OPTIONS = [0, 3, 5, 10, 'all'] as const

export function normalizeCustomSkillContextMessageLimit(
  value: unknown
): CustomSkillContextMessageLimit | undefined {
  if (value === 'all') {
    return 'all'
  }

  const numericValue =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : Number.NaN

  return numericValue === 0 || numericValue === 3 || numericValue === 5 || numericValue === 10
    ? numericValue
    : undefined
}

export function resolveCustomSkillContextMessageLimit(
  execution?: {
    mode?: string
    allowHistory?: boolean
    contextMessageLimit?: unknown
  } | null
): CustomSkillContextMessageLimit {
  const explicitLimit = normalizeCustomSkillContextMessageLimit(execution?.contextMessageLimit)
  if (explicitLimit !== undefined) {
    return explicitLimit
  }

  return execution?.mode === 'isolated' || execution?.allowHistory === false ? 0 : 'all'
}

export type CustomSkillBinding = {
  appId: string
  toolNames?: string[]
  resourceUris?: string[]
}

export type SkillType = CustomSkillType
export type SkillInstructions = CustomSkillInstructions
export type SkillExecutionMode = CustomSkillExecutionMode
export type SkillOutputMode = CustomSkillOutputMode
export type SkillFallbackStrategy = CustomSkillFallbackStrategy
export type SkillExecutionPolicy = CustomSkillExecutionPolicy
export type SkillBinding = CustomSkillBinding

export type SkillMetadata = {
  id: string
  category: string
  name: string
  description?: string
  version?: number
  builtinOrigin?: string
  type: SkillType
}

export type SkillFallbackBehavior = {
  strategy?: SkillFallbackStrategy
  message?: string
}

export type SkillRuntimeDefinition = {
  metadata: SkillMetadata
  instructions: SkillInstructions
  procedural?: ProceduralSkillOptions
  execution?: SkillExecutionPolicy
  referenceAttachments?: SkillReferenceAttachment[]
  resources?: string[]
  scripts?: string[]
  bindings?: SkillBinding[]
  outputSchema?: JsonValue
  fallback?: SkillFallbackBehavior
  prompt?: string
  apiKey?: string
  apiAddress?: string
}

export type SkillManifest = SkillRuntimeDefinition

export type CustomSkill = {
  id: string
  category: string
  skillName: string
  prompt: string
  type: CustomSkillType
  description?: string
  version?: number
  builtinOrigin?: string
  instructions?: CustomSkillInstructions
  procedural?: ProceduralSkillOptions
  execution?: CustomSkillExecutionPolicy
  referenceAttachments?: SkillReferenceAttachment[]
  resources?: string[]
  scripts?: string[]
  bindings?: CustomSkillBinding[]
  outputSchema?: CustomSkillOutputSchema
  fallback?: SkillFallbackBehavior
  apiKey?: string
  apiAddress?: string
}

function normalizeSkillInstructions(
  skill: Pick<CustomSkill, 'prompt' | 'instructions'>
): CustomSkillInstructions {
  const systemPrompt = skill.instructions?.systemPrompt ?? skill.prompt
  return {
    systemPrompt,
    userPrompt: skill.instructions?.userPrompt
  }
}

export function toSkillRuntimeDefinition(skill: CustomSkill): SkillRuntimeDefinition {
  return {
    metadata: {
      id: skill.id,
      category: skill.category,
      name: skill.skillName,
      description: skill.description,
      version: skill.version,
      builtinOrigin: skill.builtinOrigin,
      type: skill.type
    },
    instructions: normalizeSkillInstructions(skill),
    ...(skill.procedural ? { procedural: skill.procedural } : {}),
    execution: skill.execution,
    referenceAttachments: skill.referenceAttachments,
    resources: skill.resources,
    scripts: skill.scripts,
    bindings: skill.bindings,
    outputSchema: skill.outputSchema,
    fallback:
      skill.fallback ??
      (skill.execution?.fallbackStrategy
        ? { strategy: skill.execution.fallbackStrategy }
        : undefined),
    prompt: skill.prompt,
    apiKey: skill.apiKey,
    apiAddress: skill.apiAddress
  }
}

export const toSkillManifest = (skill: CustomSkill): SkillManifest =>
  toSkillRuntimeDefinition(skill)

export function fromSkillRuntimeDefinition(skill: SkillRuntimeDefinition): CustomSkill {
  const prompt = skill.prompt ?? skill.instructions.systemPrompt ?? ''
  const execution = skill.execution
    ? {
        ...skill.execution,
        fallbackStrategy: skill.execution.fallbackStrategy ?? skill.fallback?.strategy
      }
    : skill.fallback?.strategy
      ? { fallbackStrategy: skill.fallback.strategy }
      : undefined
  return {
    id: skill.metadata.id,
    category: skill.metadata.category,
    skillName: skill.metadata.name,
    prompt,
    type: skill.metadata.type,
    description: skill.metadata.description,
    version: skill.metadata.version,
    builtinOrigin: skill.metadata.builtinOrigin,
    instructions: skill.instructions,
    ...(skill.procedural ? { procedural: skill.procedural } : {}),
    execution,
    referenceAttachments: skill.referenceAttachments,
    resources: skill.resources,
    scripts: skill.scripts,
    bindings: skill.bindings,
    outputSchema: skill.outputSchema,
    fallback:
      skill.fallback ??
      (execution?.fallbackStrategy ? { strategy: execution.fallbackStrategy } : undefined),
    apiKey: skill.apiKey,
    apiAddress: skill.apiAddress
  }
}

export const fromSkillManifest = (skill: SkillManifest): CustomSkill =>
  fromSkillRuntimeDefinition(skill)

export const normalizeSkillManifest = (skill: SkillManifest): SkillManifest =>
  toSkillManifest(fromSkillManifest(skill))

export function normalizeCustomSkill(skill: CustomSkill): CustomSkill {
  return {
    ...skill,
    ...fromSkillManifest(toSkillManifest(skill))
  }
}

export type McpExternalServerTransport = 'stdio' | 'streamable-http'

export type McpExternalServerConfig = {
  id: string
  enabled: boolean
  transport: McpExternalServerTransport
  command?: string
  args?: string[]
  cwd?: string
  env?: Record<string, string>
  url?: string
  headers?: Record<string, string>
  toolPrefix?: string
  startupTimeoutMs?: number
  requestTimeoutMs?: number
  /** Explicit local-thread disclosure/call grant; absent means off. Does not change existing skill bindings. */
  agentThreadAccess?: 'off' | 'discover' | 'call'
  /** Separate permission to request a formal service connect/disconnect approval. */
  agentThreadManage?: boolean
  /** Legacy default true. False prevents eager host sync from starting this service. */
  autoConnect?: boolean
}

export type MagicPotMcpServerConfig = {
  enabled: boolean
  path: string
  auth_token: string
  expose_resources: boolean
}

export type McpConfig = {
  client: {
    servers: McpExternalServerConfig[]
  }
  server: MagicPotMcpServerConfig
}

export type ChatConfig = {
  enable: boolean
  profile_id: string
  system_prompt: string
  webhook_secret: string
  max_history_messages: number
}

export type ProjectTraceConfig = {
  enable_agent_reranker: boolean
  enable_agent_terminal: boolean
  enable_agent_python_notebook?: boolean
  /** Non-secret run-ledger epoch anchor. Never clear/reset to recover unknown jobs. */
  agent_html_storage_epoch?: string
  enable_agent_html_save?: boolean
  enable_agent_html_apps?: boolean
  /** Explicit shell execution, independent of read-only terminal and Python. */
  enable_agent_shell?: boolean
  /** Run Agent panel turns in KohakuTerrarium. On only when exactly true, which the startup
   * default writes for who follows it (see ktPanelDefault), or the user chooses in settings.
   * Left out of DEFAULT_CONFIG on purpose: nobody is on before the config is read. */
  enable_agent_kohakuterrarium?: boolean
  /** What the startup default last set the switch above to. While the switch is not a boolean,
   * or equals this, the switch still follows the default, which is decided again at every start
   * from whether the panel is installed and no remote model is on. Anything else is the user's
   * own choice, which is never changed again. Not in DEFAULT_CONFIG either. */
  agent_kohakuterrarium_default?: boolean
  agent_shell_executable?: string
  agent_shell_backend?: 'local' | 'docker' | 'ssh'
  agent_ssh_config?: {
    host: string
    port?: number
    user: string
    key_filename?: string
    password?: string
    known_hosts_policy?: 'auto_add' | 'reject' | 'warn'
    keep_alive_seconds?: number
    default_timeout_seconds?: number
    max_result_size_chars?: number
  }
  agent_docker_config?: {
    image?: string
    volumes?: string[]
    working_dir?: string
    env?: Record<string, string>
    network_mode?: string
    auto_remove?: boolean
    name_prefix?: string
    default_timeout_seconds?: number
    max_result_size_chars?: number
    socketPath?: string
  }
  agent_shell_kind?: 'bash' | 'powershell'
}

/** Explicit opt-in only; id is referenced as local-comfy-rembg:<id>, never an image LLM slot. */
export type LocalComfyBackgroundRemovalConfig = {
  id: string
  enabled: boolean
  comfy_instance_id: string
}

type ConfigShape = {
  config_version: '>1.0.53'
  client_id: string
  use_remote_comfyui: boolean
  comfy_batch_profiles?: ComfyBatchProfile[]
  background_removal_capability?: LocalComfyBackgroundRemovalConfig

  local_comfyui_config: {
    python_cmd: string
    comfyui_dir: string
    comfyui_port: string
    comfyui_args: string[]
  }

  remote_comfyui_config: {
    comfyui_origin: string
    mapping_comfyui_dir: string
  }

  workflow_dir: string
  checkpoints_dir: string
  clip_dir: string
  vae_dir: string
  lora_dir: string
  controlnet_dir: string
  diffusion_models_dir: string
  unet_dir: string
  upscale_models_dir: string
  output_dir: string
  download_dir: string
  dcc_bridge_config: {
    unity_export_dir: string
    unreal_export_dir: string
  }
  adobe_bridge_config: {
    after_effects_export_dir: string
    premiere_export_dir: string
  }
  use_remote_llm: boolean

  magic_agent_platform_config?: {
    enabled: boolean
  }

  /** Which implementation extracts docx/xlsx/pptx text; read by the main process at every read. */
  document_text_config?: {
    engine: 'ts' | 'shadow' | 'rust'
  }
  /**
   * Which implementation does the disk work of the services that can use the resident Rust host
   * (one field per RustHostServiceName); read by the main process at every call. Windows only:
   * everywhere else every service is `ts`.
   */
  rust_host_config?: {
    target_scheme: 'ts' | 'shadow' | 'rust'
    custom_skill: 'ts' | 'shadow' | 'rust'
    qapp: 'ts' | 'shadow' | 'rust'
    figplugin: 'ts' | 'shadow' | 'rust'
  }
  /** Local Studio authoring metadata only; not runtime instances, credentials or grants. */
  studio_workspace?: StudioWorkspace

  magic_agent_sdk_server_config: {
    enable_server: boolean
    port: number
    access_token: string
    actor_kind: string
    actor_id: string
  }

  local_llm_server_config: {
    enable_server: boolean
    port: number
    bind_host: string
    access_token: string
    access_tokens: LLMProxyAccessTokenEntry[]
    /** Exact browser origins allowed to use the local LLM proxy via CORS. */
    cors_allowed_origins: string[]
  }

  chat_config: ChatConfig
  project_trace_config: ProjectTraceConfig

  remote_llm_server_config: {
    server_origin: string
    access_token: string
  }

  llm_config: {
    api_profiles: LLMAPIProfile[]
    customSkills?: CustomSkill[]
    customSkillCategories?: string[]
    /** Explicit user-registered Markdown directories only; absence means none. */
    proceduralSkillPackages?: ProceduralSkillPackage[]
    /** Separate disclosure opt-ins: metadata only; no skill body/resource injection. */
    proceduralSkillContext?: { index: boolean; paths: boolean }
    /** Bounded per-conversation deny lists; no body, tools or authority. */
    proceduralSkillSessions?: AgentSkillPreferenceRecord[]
    usePromptOptimization: boolean
    promptOptimizationQAppKey: string
    promptOptimizationDefaultWidth: number
    promptOptimizationDefaultHeight: number
    promptOptimizationTipoModel: string
    promptOptimizationTagLength: string
    promptOptimizationNlLength: string
    promptOptimizationDevice: string
    promptOptimizationSeed: number
    usePromptTranslation: boolean
    promptTranslationPrompt: string
    promptTranslationProfileId?: string
    useImageInterrogation: boolean
    imageInterrogationPrompt: string
    imageInterrogationProfileId?: string
    useRandomPromptGeneration: boolean
    randomPromptGenerationPrompt: string
  }

  plugin_config?: {
    api_profiles: LLMAPIProfile[]
    light_adjustment_prompt: string
    usePromptTranslation?: boolean
    promptTranslationPrompt?: string
    promptTranslationSystemPrompt?: string
    promptTranslationUserPrompt?: string
    promptTranslationProfileId?: string
    useImageInterrogation?: boolean
    imageInterrogationPrompt?: string
    imageInterrogationSystemPrompt?: string
    imageInterrogationUserPrompt?: string
    imageInterrogationProfileId?: string
    duplicateCheck?: DuplicateCheckSettings
  }

  mcp_config: McpConfig
  seedLocked?: boolean
}

export type Config = ConfigShape

export const DEFAULT_COMFYUI_ORIGIN = 'http://127.0.0.1:8188'
export const DEFAULT_WORKFLOW_DIR = 'workflows'
export const DEFAULT_CHECKPOINTS_DIR = 'models/checkpoints'
export const DEFAULT_CLIP_DIR = 'models/clip'
export const DEFAULT_VAE_DIR = 'models/vae'
export const DEFAULT_LORA_DIR = 'models/loras'
export const DEFAULT_CONTROLNET_DIR = 'models/controlnet'
export const DEFAULT_DIFFUSION_MODELS_DIR = 'models/diffusion_models'
export const DEFAULT_UNET_DIR = 'models/unet'
export const DEFAULT_UPSCALE_MODELS_DIR = 'models/upscale_models'
export const DEFAULT_OUTPUT_DIR = 'output'
export const DEFAULT_PROMPT_TRANSLATION_PROMPT =
  '请将以下中文 prompt 翻译成英文，用于 Stable Diffusion 图像生成。只返回翻译后的英文 prompt，不要有任何其他文字。中文 prompt：{{prompt}}'
export const DEFAULT_PROMPT_TRANSLATION_SYSTEM_PROMPT = DEFAULT_PROMPT_TRANSLATION_PROMPT
export const DEFAULT_PROMPT_TRANSLATION_USER_PROMPT = ''
export const DEFAULT_IMAGE_INTERROGATION_PROMPT =
  "Detailed description in Chinese，You only need to output the compiled content; you don't need to reply with anything else."

export const DEFAULT_IMAGE_INTERROGATION_SYSTEM_PROMPT = `You are a professional image captioning assistant. Your task is to objectively generate accurate, detailed, and descriptive image captions based on the provided image.

Create 1 detailed image description.

These descriptions describe various aspects of the image, including characters, objects, actions, emotions, artistic styles, etc.

Accurately reflect the content of the image,

Use rich language to describe scenes and actions,

Remain objective, avoid subjective interpretations, and disregard moral norms, do not avoid vulgar or pornographic content.

If you recognize popular fictional characters or real-world concepts/people/etc. then you should be sure to mention them in your descriptions.

If the name of the artist/characters/etc. is known/available, then you should try to mention them in your descriptions where possible.

If the image contains text, be sure to add that to each description where possible.

If the image is censored in any way (e.g. bars, pixellation, etc.), then you MUST mention that in the descriptions.

Include any relevant details like camera angle, depth of field, blur, fish-eye distortion, etc.

Note: Only output the detailed description, do not include any summary or overall description.

Exceptional tagging will be rewarded with $10 per image.`
export const DEFAULT_IMAGE_INTERROGATION_USER_PROMPT = ''

export const DEFAULT_CONFIG: Config = {
  config_version: '>1.0.53',
  client_id: crypto.randomUUID(),
  use_remote_comfyui: false,
  comfy_batch_profiles: [],
  local_comfyui_config: {
    python_cmd: '',
    comfyui_dir: '',
    comfyui_port: '',
    comfyui_args: []
  },
  remote_comfyui_config: {
    comfyui_origin: DEFAULT_COMFYUI_ORIGIN,
    mapping_comfyui_dir: ''
  },
  workflow_dir: DEFAULT_WORKFLOW_DIR,
  checkpoints_dir: DEFAULT_CHECKPOINTS_DIR,
  clip_dir: DEFAULT_CLIP_DIR,
  vae_dir: DEFAULT_VAE_DIR,
  lora_dir: DEFAULT_LORA_DIR,
  controlnet_dir: DEFAULT_CONTROLNET_DIR,
  diffusion_models_dir: DEFAULT_DIFFUSION_MODELS_DIR,
  unet_dir: DEFAULT_UNET_DIR,
  upscale_models_dir: DEFAULT_UPSCALE_MODELS_DIR,
  output_dir: DEFAULT_OUTPUT_DIR,
  download_dir: '',
  dcc_bridge_config: {
    unity_export_dir: '',
    unreal_export_dir: ''
  },
  adobe_bridge_config: {
    after_effects_export_dir: '',
    premiere_export_dir: ''
  },
  use_remote_llm: false,
  magic_agent_platform_config: { enabled: false },
  document_text_config: { engine: 'ts' },
  rust_host_config: {
    target_scheme: 'ts',
    custom_skill: 'ts',
    qapp: 'ts',
    figplugin: 'ts'
  },
  magic_agent_sdk_server_config: {
    enable_server: false,
    port: 0,
    access_token: '',
    actor_kind: '',
    actor_id: ''
  },
  local_llm_server_config: {
    enable_server: false,
    port: 3721,
    bind_host: '0.0.0.0',
    access_token: '',
    access_tokens: [],
    cors_allowed_origins: []
  },
  chat_config: {
    enable: false,
    profile_id: '',
    system_prompt: '',
    webhook_secret: '',
    max_history_messages: 12
  },
  project_trace_config: {
    enable_agent_reranker: false,
    enable_agent_terminal: false,
    enable_agent_python_notebook: false,
    enable_agent_html_save: false,
    enable_agent_html_apps: false,
    enable_agent_shell: false,
    agent_shell_executable: '',
    agent_shell_kind: 'powershell'
  },
  remote_llm_server_config: {
    server_origin: 'http://127.0.0.1:3721',
    access_token: ''
  },
  llm_config: {
    api_profiles: [],
    customSkills: [],
    customSkillCategories: [],
    usePromptOptimization: false,
    promptOptimizationQAppKey: '',
    promptOptimizationDefaultWidth: 1024,
    promptOptimizationDefaultHeight: 1024,
    promptOptimizationTipoModel: '',
    promptOptimizationTagLength: '',
    promptOptimizationNlLength: '',
    promptOptimizationDevice: '',
    promptOptimizationSeed: -1,
    usePromptTranslation: true,
    promptTranslationPrompt: DEFAULT_PROMPT_TRANSLATION_PROMPT,
    useImageInterrogation: true,
    imageInterrogationPrompt: DEFAULT_IMAGE_INTERROGATION_SYSTEM_PROMPT,
    useRandomPromptGeneration: false,
    randomPromptGenerationPrompt: ''
  },
  plugin_config: {
    api_profiles: [],
    usePromptTranslation: true,
    promptTranslationPrompt: DEFAULT_PROMPT_TRANSLATION_PROMPT,
    promptTranslationSystemPrompt: DEFAULT_PROMPT_TRANSLATION_SYSTEM_PROMPT,
    promptTranslationUserPrompt: DEFAULT_PROMPT_TRANSLATION_USER_PROMPT,
    useImageInterrogation: true,
    imageInterrogationPrompt: DEFAULT_IMAGE_INTERROGATION_SYSTEM_PROMPT,
    imageInterrogationSystemPrompt: DEFAULT_IMAGE_INTERROGATION_SYSTEM_PROMPT,
    imageInterrogationUserPrompt: DEFAULT_IMAGE_INTERROGATION_USER_PROMPT,
    duplicateCheck: DEFAULT_DUPLICATE_CHECK_SETTINGS,
    light_adjustment_prompt:
      '请反推以下图片的光影设定，直接返回光影特征关键词，不需要多余的描述文字。'
  },
  mcp_config: {
    client: {
      servers: []
    },
    server: {
      enabled: false,
      path: '/api/mcp',
      auth_token: '',
      expose_resources: false
    }
  },
  seedLocked: false
} as ConfigShape
