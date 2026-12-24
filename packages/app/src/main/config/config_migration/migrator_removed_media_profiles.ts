import { Config } from '@shared/config/config'
import { DeepPartial } from '@shared/utils/utilTypes'
import { Migrator } from './migrator'

// Hunyuan3D, Tripo3D, Kling / Seedance video and local ONNX model profiles were removed. Their saved
// records would otherwise read as ordinary API profiles, so they are dropped on load together with
// the fields and the top-level `aigc3d_config` block that only they used.
const REMOVED_PROFILE_FIELDS = [
  'api_secret',
  'local_model_path',
  'tencent_secret_id',
  'tencent_secret_key',
  'api_region',
  'cos_bucket',
  'cos_region',
  'cos_key_prefix'
] as const

// Not hunyuan.cloud.tencent.com: that host serves the ordinary Hunyuan chat models.
const REMOVED_PROFILE_HOST_DOMAINS = ['tripo3d.ai', 'tripo3d.com', 'ai3d.cloud.tencent.com']

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)

const readText = (value: unknown): string =>
  typeof value === 'string' ? value.trim().toLowerCase() : ''

const readHostname = (value: unknown): string => {
  const text = readText(value)
  if (!text) return ''
  try {
    return new URL(text.includes('://') ? text : `https://${text}`).hostname
  } catch {
    return ''
  }
}

const isRemovedMediaProfile = (profile: Record<string, unknown>): boolean => {
  const callType = readText(profile.call_type)
  if (callType === 'local' || callType === 'tripo' || callType === 'hunyuan3d') return true

  const provider = readText(profile.provider)
  if (provider === 'kling' || provider === 'volcengine') return true
  if (readText(profile.model_use) === 'video') return true

  const modelName = readText(profile.model_name)
  if (modelName.includes('tripo') || modelName.includes('hunyuan3d')) return true

  const hostname = readHostname(profile.base_url)
  return REMOVED_PROFILE_HOST_DOMAINS.some(
    (domain) => hostname === domain || hostname.endsWith(`.${domain}`)
  )
}

const migrateProfiles = (profiles: unknown): unknown => {
  if (!Array.isArray(profiles)) return profiles

  return profiles
    .filter((profile) => !isRecord(profile) || !isRemovedMediaProfile(profile))
    .map((profile) => {
      if (!isRecord(profile)) return profile
      if (!REMOVED_PROFILE_FIELDS.some((field) => field in profile)) return profile

      const nextProfile = { ...profile }
      for (const field of REMOVED_PROFILE_FIELDS) delete nextProfile[field]
      return nextProfile
    })
}

const migrateProfileContainer = (container: unknown): unknown =>
  isRecord(container) && Array.isArray(container.api_profiles)
    ? { ...container, api_profiles: migrateProfiles(container.api_profiles) }
    : container

export const migratorRemovedMediaProfiles: Migrator<DeepPartial<Config>> = {
  migrate: (config: unknown): DeepPartial<Config> => {
    if (!isRecord(config)) {
      return {}
    }

    const { aigc3d_config: _aigc3dConfig, ...nextConfig } = config
    if ('llm_config' in nextConfig) {
      nextConfig.llm_config = migrateProfileContainer(nextConfig.llm_config)
    }
    if ('plugin_config' in nextConfig) {
      nextConfig.plugin_config = migrateProfileContainer(nextConfig.plugin_config)
    }

    return nextConfig as DeepPartial<Config>
  }
}
