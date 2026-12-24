import { MOVED_QAPP_PROFILE_ID_SUFFIX } from '@shared/config/apiProfileSelectors'
import { Config } from '@shared/config/config'
import { DeepPartial } from '@shared/utils/utilTypes'
import { Migrator } from './migrator'

// Up to 1.0.118 Quick Apps had their own API profiles in plugin_config. They now use the Agent
// profiles in llm_config and nothing lists the old ones any more, so move those over on load.
const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)

const isDeepEqual = (left: unknown, right: unknown): boolean => {
  if (left === right) return true
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item, index) => isDeepEqual(item, right[index]))
    )
  }
  if (!isRecord(left) || !isRecord(right)) return false
  const keys = Object.keys(left)
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && isDeepEqual(left[key], right[key]))
  )
}

const isEmptyFieldValue = (value: unknown): boolean =>
  value === undefined ||
  value === null ||
  value === '' ||
  value === false ||
  (Array.isArray(value) && value.length === 0)

// Drop a Quick App copy only when every non-empty field it declares matches the Agent profile;
// anything it adds or disagrees on (for example a vision-model flag) must survive under a new id.
const isCoveredByAgentProfile = (
  quickAppProfile: Record<string, unknown>,
  agentProfile: Record<string, unknown>
): boolean =>
  Object.keys(quickAppProfile).every(
    (field) =>
      field === 'id' ||
      isEmptyFieldValue(quickAppProfile[field]) ||
      isDeepEqual(quickAppProfile[field], agentProfile[field])
  )

export const migratorQAppApiProfiles: Migrator<DeepPartial<Config>> = {
  migrate: (config: unknown): DeepPartial<Config> => {
    if (!isRecord(config) || !isRecord(config.plugin_config)) return config as DeepPartial<Config>
    const quickAppProfiles = config.plugin_config.api_profiles
    if (!Array.isArray(quickAppProfiles) || quickAppProfiles.length === 0) {
      return config as DeepPartial<Config>
    }

    const llmConfig = isRecord(config.llm_config) ? config.llm_config : {}
    const profiles: unknown[] = Array.isArray(llmConfig.api_profiles)
      ? [...llmConfig.api_profiles]
      : []
    const findById = (id: unknown): Record<string, unknown> | undefined =>
      profiles.filter(isRecord).find((profile) => profile.id === id)
    const renamedIds = new Map<unknown, string>()

    for (const profile of quickAppProfiles) {
      if (!isRecord(profile)) continue
      // A hand-written profile may have no id; only its content can tell whether it is a copy.
      const existing = profile.id
        ? findById(profile.id)
        : profiles.filter(isRecord).find((other) => isCoveredByAgentProfile(profile, other))
      if (!existing) {
        profiles.push(profile)
        continue
      }
      // Both lists once started as copies with equal ids; keep a copy that was edited since.
      if (isCoveredByAgentProfile(profile, existing)) continue
      let id = `${String(profile.id)}${MOVED_QAPP_PROFILE_ID_SUFFIX}`
      while (findById(id)) id += MOVED_QAPP_PROFILE_ID_SUFFIX
      renamedIds.set(profile.id, id)
      profiles.push({ ...profile, id })
    }

    const pluginConfig: Record<string, unknown> = { ...config.plugin_config, api_profiles: [] }
    for (const field of ['promptTranslationProfileId', 'imageInterrogationProfileId']) {
      const renamedId = renamedIds.get(pluginConfig[field])
      if (renamedId) pluginConfig[field] = renamedId
    }

    return {
      ...config,
      llm_config: { ...llmConfig, api_profiles: profiles },
      plugin_config: pluginConfig
    } as DeepPartial<Config>
  }
}
