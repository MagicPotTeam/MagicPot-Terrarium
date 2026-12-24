import { Config } from '@shared/config/config'
import { DeepPartial } from '@shared/utils/utilTypes'
import { migratorChatConfig } from './migrator_chat_config'
import { migrator1_0_53 } from './migrator_1.0.53'
import { migratorLegacyLLM } from './migrator_legacy_llm'
import { migratorQAppApiProfiles } from './migrator_qapp_api_profiles'
import { migratorQAppImageInterrogationPrompt } from './migrator_qapp_image_interrogation_prompt'
import { migratorRemovedFigmaConfig } from './migrator_removed_figma_config'
import { migratorRemovedMediaProfiles } from './migrator_removed_media_profiles'
import { migratorWorkflowDir } from './migrator_workflow_dir'

const migrators = [
  migratorChatConfig,
  migrator1_0_53,
  migratorLegacyLLM,
  migratorQAppImageInterrogationPrompt,
  migratorWorkflowDir,
  migratorRemovedMediaProfiles,
  // After the removed profiles are gone, so that none of those is moved.
  migratorQAppApiProfiles,
  migratorRemovedFigmaConfig
]

/** Only remove retired feature data; do not normalise unrelated recovery settings. */
export function removeRetiredConfigData(config: unknown): DeepPartial<Config> {
  return migratorRemovedFigmaConfig.migrate(migratorRemovedMediaProfiles.migrate(config))
}

export function migrateConfig(config: unknown): DeepPartial<Config> {
  for (const migrator of migrators) {
    config = migrator.migrate(config)
  }
  return config as DeepPartial<Config>
}
