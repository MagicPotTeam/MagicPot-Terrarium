import { isRunnableProfile, resolveProfileModelUse } from '@shared/llm'
import type { Config, LLMAPIProfile } from './config'
import { sharedHostExtensionApiV1 } from '@shared/extensions/generatedRegistry'

/** Quick Apps use the Agent thread profiles; plugin_config.api_profiles is merged into them on load. */
export const getQAppApiProfiles = (config: Config): LLMAPIProfile[] => {
  const profiles = config.llm_config?.api_profiles ?? []
  return sharedHostExtensionApiV1.llmProfiles.reduce(
    (current, extension) => extension.transformQAppApiProfiles?.(current, config) ?? current,
    profiles
  )
}

/** Ends the id of a Quick App profile that had to be renamed when the two lists were merged. */
export const MOVED_QAPP_PROFILE_ID_SUFFIX = '-qapp'

const apiProfileHost = (profile: LLMAPIProfile): string => {
  try {
    return new URL(profile.base_url).host
  } catch {
    return profile.base_url || ''
  }
}

/** One menu label per profile. Profiles that share a model name also show their host. */
export const getApiProfileLabels = (profiles: LLMAPIProfile[]): string[] => {
  const names = profiles.map((profile) => profile.model_name || 'Unnamed Model')
  const labels = names.map((name, index) => {
    const host = apiProfileHost(profiles[index])
    return names.indexOf(name) === names.lastIndexOf(name) || !host ? name : `${name} (${host})`
  })
  return labels.map((label, index) => {
    const earlier = labels.slice(0, index).filter((other) => other === label).length
    return earlier ? `${label} #${earlier + 1}` : label
  })
}

export const isConfiguredApiProfile = (profile: LLMAPIProfile): boolean =>
  isRunnableProfile(profile)

export const isVisionCapableApiProfile = (profile: LLMAPIProfile): boolean => {
  for (const extension of sharedHostExtensionApiV1.llmProfiles) {
    const resolved = extension.isVisionCapableProfile?.(profile)
    if (resolved !== undefined) return resolved
  }
  const modelUse = resolveProfileModelUse(profile)
  return (
    Boolean(profile.is_vision_model) ||
    modelUse === 'agent' ||
    modelUse === 'multimodal' ||
    modelUse === 'vision' ||
    modelUse === 'ocr'
  )
}
