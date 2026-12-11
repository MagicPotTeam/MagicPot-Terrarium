import { Config } from '@shared/config/config'
import { DeepPartial } from '@shared/utils/utilTypes'
import { Migrator } from './migrator'

// The canvas-side Figma binding (personal access token, auto check settings) was removed. Its
// top-level `figma_config` block is dropped on load so a saved token does not linger in the
// config file (and its recovery copy) after the settings that read it are gone.
export const migratorRemovedFigmaConfig: Migrator<DeepPartial<Config>> = {
  migrate: (config: unknown): DeepPartial<Config> => {
    if (!config || typeof config !== 'object') {
      return {}
    }

    const { figma_config: _figmaConfig, ...nextConfig } = config as Record<string, unknown>
    return nextConfig as DeepPartial<Config>
  }
}
