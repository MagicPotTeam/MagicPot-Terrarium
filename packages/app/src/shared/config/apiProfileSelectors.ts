import { isRunnableProfile, resolveProfileModelUse } from '@shared/llm'
import type { Config, LLMAPIProfile } from './config'
import { sharedHostExtensionApiV1 } from '@shared/extensions/generatedRegistry'

/** Quick Apps use the Agent thread profiles; legacy plugin_config.api_profiles is not read. */
export const getQAppApiProfiles = (config: Config): LLMAPIProfile[] => {
  const profiles = config.llm_config?.api_profiles ?? []
  return sharedHostExtensionApiV1.llmProfiles.reduce(
    (current, extension) => extension.transformQAppApiProfiles?.(current, config) ?? current,
    profiles
  )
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
