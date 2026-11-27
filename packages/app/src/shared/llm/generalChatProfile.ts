import type { LLMAPIProfile } from '@shared/config/config'
import { parseCodexModelProfileId } from './modelCatalog'
import { resolveProfileModelUse } from './utils'

// These two virtual selectors are media commands, not ordinary Agent profiles.
export const isGeneralMediaSelector = (id?: string | null): boolean =>
  ['hunyuan3d-pro', 'tripo3d-pro'].includes((id ?? '').split('::', 1)[0])

export function generalProfileModel(profile: Partial<LLMAPIProfile>, id?: string | null): string {
  const selection = parseCodexModelProfileId(id)
  return selection &&
    selection.profileId === profile.id &&
    (profile.call_type === 'cliproxyapi' || profile.auth_mode === 'codex_oauth')
    ? selection.modelName
    : profile.model_name || ''
}

/** The preference never selects another model or changes a specialized provider route. */
export function supportsGeneralChat(profile: Partial<LLMAPIProfile>, id?: string | null): boolean {
  const model = generalProfileModel(profile, id)
  return (
    !isGeneralMediaSelector(id || profile.id) &&
    profile.api_mode !== 'images' &&
    !profile.tagger_endpoint &&
    (!profile.tagger_provider || profile.tagger_provider === 'default') &&
    !model.toLowerCase().includes('glm-ocr') &&
    ['agent', 'chat', 'vision', 'multimodal'].includes(
      resolveProfileModelUse({ ...profile, model_name: model })
    )
  )
}
