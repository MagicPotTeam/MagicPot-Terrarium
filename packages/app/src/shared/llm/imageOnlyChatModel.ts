import { parseCodexModelProfileId } from './modelCatalog'

/** Known image generators, not a guess based on a name containing “image”. */
export const isImageOnlyModelName = (value: unknown): boolean =>
  typeof value === 'string' &&
  /^(?:gpt-image-.+|chatgpt-image-latest|dall-e-[23])$/iu.test(value.trim())

export const isImageOnlyChatProfile = (profile: {
  id?: string
  model_name?: string
  api_mode?: string
  openai_api_modes?: unknown
  model_use?: string
  base_url?: string
}): boolean => {
  const catalogModel = parseCodexModelProfileId(profile.id)
  if (profile.api_mode === 'images' || profile.model_use === 'image') return true

  const modes = profile.openai_api_modes
  if (modes && typeof modes === 'object' && !Array.isArray(modes)) {
    const defaultMode = (modes as Record<string, unknown>).default
    if (defaultMode === 'images') return true
  }

  if (isImageOnlyModelName(catalogModel?.modelName ?? profile.model_name)) return true
  if (profile.api_mode && profile.api_mode !== 'auto' && profile.api_mode !== 'images') return false
  const baseUrl = profile.base_url?.trim()
  if (!baseUrl) return false
  try {
    return /\/images(?:\/|$)/iu.test(new URL(baseUrl).pathname)
  } catch {
    return false
  }
}
