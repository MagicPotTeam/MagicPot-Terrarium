import { describe, expect, it } from 'vitest'
import { migrateConfig } from './index'
import { migratorRemovedFigmaConfig } from './migrator_removed_figma_config'

describe('migratorRemovedFigmaConfig', () => {
  it('drops the removed figma_config block, including a saved personal access token', () => {
    const migrated = migratorRemovedFigmaConfig.migrate({
      figma_config: {
        personal_access_token: 'figd_secret',
        auto_check_updates: true,
        auto_check_interval_minutes: 15
      },
      use_remote_llm: true
    }) as Record<string, unknown>

    expect(migrated).not.toHaveProperty('figma_config')
    expect(migrated.use_remote_llm).toBe(true)
  })

  it('keeps configs without figma_config untouched', () => {
    const config = { use_remote_llm: false, some_unknown_key: 'kept' }
    const migrated = migratorRemovedFigmaConfig.migrate(config)

    expect(migrated).toEqual(config)
  })

  it('is idempotent and leaves other settings alone', () => {
    const once = migratorRemovedFigmaConfig.migrate({
      figma_config: { personal_access_token: 'figd_secret' },
      figplugin_config: { enabled: true }
    })
    const twice = migratorRemovedFigmaConfig.migrate(once)

    expect(twice).toEqual(once)
    expect(twice).toEqual({ figplugin_config: { enabled: true } })
  })

  it('runs as part of the config migration chain', () => {
    const migrated = migrateConfig({
      figma_config: { personal_access_token: 'figd_secret' }
    }) as Record<string, unknown>

    expect(migrated).not.toHaveProperty('figma_config')
  })
})
