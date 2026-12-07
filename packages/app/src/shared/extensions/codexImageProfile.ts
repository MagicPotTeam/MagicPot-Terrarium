import type { Config, LLMAPIProfile } from '@shared/config/config'
import { parseCodexModelProfileId } from './codexModelCatalog'
import { resolveProfileModelUse, resolveProfileProvider } from '@shared/llm/utils'
import { retiredProfileKind } from '@shared/llm/retiredProfile'
import { isImageOnlyChatProfile } from '@shared/llm/imageOnlyChatModel'
import { validateProviderBaseUrl } from '@shared/llm/providerEndpointPolicy'

type ImageBackend = {
  backend: 'codex-json-oauth' | 'codex-json-api-key' | 'openai-images-api-key'
  endpoint: string
}
type ImageCapability = ImageBackend & { sourceProfileId: string; imageProfileId: string }
type ImageConfig = Pick<Config, 'llm_config' | 'use_remote_llm'>
const hasSingleApiKey = (profile: LLMAPIProfile): boolean =>
  (!profile.auth_mode || profile.auth_mode === 'api_key') &&
  typeof profile.api_key === 'string' &&
  !!profile.api_key.trim() &&
  !/[\r\n]/u.test(profile.api_key)

function codexTransport(profile: LLMAPIProfile): ImageBackend | undefined {
  if (profile.call_type === 'cliproxyapi') {
    if (!hasSingleApiKey(profile)) return undefined
    try {
      const endpoint = validateProviderBaseUrl(profile.base_url).replace(/\/+$/u, '')
      const parsed = new URL(endpoint)
      if (
        parsed.hostname.toLowerCase().replace(/\.$/u, '') === 'api.openai.com' ||
        /\/(responses|chat\/completions|images(?:\/(?:edits|generations))?)$/iu.test(
          decodeURIComponent(parsed.pathname)
        )
      )
        return undefined
      return {
        backend: /\/v1$/i.test(parsed.pathname) ? 'openai-images-api-key' : 'codex-json-api-key',
        endpoint
      }
    } catch {
      return undefined
    }
  }
  if (profile.auth_mode === 'codex_oauth' && (!profile.call_type || profile.call_type === 'codex'))
    return { backend: 'codex-json-oauth', endpoint: 'https://chatgpt.com/backend-api/codex' }
  return undefined
}

/** Pure chat-tool/settings eligibility. Never widen it for an image-only composer action. */
export function resolveCodexImageBackend(profile: LLMAPIProfile): ImageBackend | undefined {
  if (['image', 'video', 'ocr'].includes(resolveProfileModelUse(profile))) return undefined
  return codexTransport(profile)
}

/** A directly selected native Images configuration uses its own transport and key, never OAuth
 * or a model name supplied by the renderer. No login, discovery, network or storage here. */
function explicitImageBackend(profile: LLMAPIProfile): ImageBackend | undefined {
  if (retiredProfileKind(profile) || ['video', 'ocr'].includes(resolveProfileModelUse(profile)))
    return undefined
  const codex = codexTransport(profile)
  if (codex) return codex
  if (
    (profile.call_type && profile.call_type !== 'api') ||
    (profile.api_mode && profile.api_mode !== 'auto' && profile.api_mode !== 'images') ||
    !isImageOnlyChatProfile(profile) ||
    resolveProfileProvider(profile) !== 'openai' ||
    !hasSingleApiKey(profile)
  )
    return undefined
  try {
    const base = validateProviderBaseUrl(profile.base_url).replace(/\/+$/u, '')
    const endpoint = base.replace(/\/images(?:\/(?:generations|edits))?$/iu, '')
    const url = new URL(endpoint)
    if (/\/(?:chat\/completions|responses|images(?:\/|$))/iu.test(decodeURIComponent(url.pathname)))
      return undefined
    // Only the native Images protocol may use the official API, at its documented base.
    if (
      url.hostname.replace(/\.$/u, '') === 'api.openai.com' &&
      endpoint !== 'https://api.openai.com/v1'
    )
      return undefined
    return { backend: 'openai-images-api-key', endpoint }
  } catch {
    return undefined
  }
}

function selectedCapability(
  config: ImageConfig,
  profileId: string | null | undefined,
  explicit: boolean
): ImageCapability | undefined {
  if (config.use_remote_llm || !profileId) return undefined
  const sourceProfileId = parseCodexModelProfileId(profileId)?.profileId ?? profileId
  const profiles = config.llm_config.api_profiles
  const sources = profiles.filter((candidate) => candidate.id === sourceProfileId)
  if (sources.length !== 1) return undefined
  const source = sources[0]
  const use = resolveProfileModelUse(source)
  if ((explicit && retiredProfileKind(source)) || use === 'ocr' || (use === 'image' && !explicit))
    return undefined
  if (!explicit) {
    // Automatic image_gen backend (no settings control): a still-eligible saved link, else
    // this profile's own backend, else the first eligible profile. Never a transitive link.
    const route = (imageProfileId: string): ImageCapability | undefined => {
      const targets = profiles.filter((candidate) => candidate.id === imageProfileId)
      const backend = targets.length === 1 ? resolveCodexImageBackend(targets[0]) : undefined
      return backend ? { sourceProfileId, imageProfileId, ...backend } : undefined
    }
    const saved = source.codex_image_profile_id
    const linked =
      typeof saved === 'string' && saved.trim() && saved === saved.trim() ? route(saved) : undefined
    if (linked) return linked
    for (const candidate of [source, ...profiles]) {
      const automatic = route(candidate.id)
      if (automatic) return automatic
    }
    return undefined
  }
  // An image-only service is the user's actual selection; don't follow a stale chat binding on it.
  const selection =
    explicit && isImageOnlyChatProfile(source) ? undefined : source.codex_image_profile_id
  if (
    selection !== undefined &&
    (typeof selection !== 'string' || !selection.trim() || selection !== selection.trim())
  )
    return undefined
  const imageProfileId = selection ?? sourceProfileId
  const targets = profiles.filter((candidate) => candidate.id === imageProfileId)
  if (targets.length !== 1) return undefined
  const route = explicit ? explicitImageBackend(targets[0]) : resolveCodexImageBackend(targets[0])
  return route ? { sourceProfileId, imageProfileId, ...route } : undefined
}

/** A local chat profile's automatic image_gen backend: saved link, own backend, first eligible. */
export function resolveCodexThreadImageCapability(
  config: ImageConfig,
  profileId: string | null | undefined
): ImageCapability | undefined {
  return selectedCapability(config, profileId, false)
}

/** Separate action: unlike chat-tool discovery, an explicitly selected image-only service is valid. */
export function resolveExplicitCodexImageCapability(
  config: ImageConfig,
  profileId: string | null | undefined
): ImageCapability | undefined {
  return selectedCapability(config, profileId, true)
}
