import { describe, expect, it } from 'vitest'
import { getQAppApiProfiles } from '@shared/config/apiProfileSelectors'
import type { Config } from '@shared/config/config'
import { migrateConfig } from './index'

type ProfileLists = {
  llm_config: { api_profiles: Array<Record<string, unknown>> }
  plugin_config: Record<string, unknown> & { api_profiles: unknown[] }
}

const profile = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  model_name: 'gpt-5',
  base_url: 'https://relay.example/v1',
  api_key: `key-${id}`,
  is_ollama: false,
  ...overrides
})
const migrate = (config: unknown) => migrateConfig(config) as unknown as ProfileLists

describe('migratorQAppApiProfiles', () => {
  it('makes a profile that only Quick Apps had available to Quick Apps again', () => {
    const migrated = migrate({
      use_remote_llm: false,
      llm_config: { api_profiles: [profile('agent')] },
      plugin_config: {
        api_profiles: [profile('quick-app')],
        promptTranslationProfileId: 'quick-app'
      }
    })

    expect(migrated.llm_config.api_profiles).toEqual([profile('agent'), profile('quick-app')])
    expect(migrated.plugin_config.promptTranslationProfileId).toBe('quick-app')
    expect(getQAppApiProfiles(migrated as unknown as Config).map(({ id }) => id)).toEqual([
      'agent',
      'quick-app'
    ])
  })

  it('does not bring back a moved profile that the user deleted later', () => {
    const migrated = migrate({
      llm_config: { api_profiles: [] },
      plugin_config: { api_profiles: [profile('quick-app')] }
    })
    migrated.llm_config.api_profiles = []

    expect(migrate(migrated).llm_config.api_profiles).toEqual([])
  })

  it('does not duplicate a profile that both lists share', () => {
    const migrated = migrate({
      llm_config: { api_profiles: [profile('shared')] },
      plugin_config: { api_profiles: [profile('shared')] }
    })

    expect(migrated.llm_config.api_profiles).toEqual([profile('shared')])
  })

  it('keeps a Quick App copy that was edited, and what pointed to it', () => {
    const edited = profile('shared', { model_name: 'qwen-vl-max', api_key: 'other' })
    const migrated = migrate({
      llm_config: { api_profiles: [profile('shared')] },
      plugin_config: { api_profiles: [edited], imageInterrogationProfileId: 'shared' }
    })

    expect(migrated.llm_config.api_profiles).toEqual([
      profile('shared'),
      { ...edited, id: 'shared-qapp' }
    ])
    expect(migrated.plugin_config.imageInterrogationProfileId).toBe('shared-qapp')
  })

  it('keeps a Quick App copy that declares a capability the Agent profile lacks', () => {
    const vision = profile('shared', { is_vision_model: true })
    const migrated = migrate({
      llm_config: { api_profiles: [profile('shared')] },
      plugin_config: { api_profiles: [vision], imageInterrogationProfileId: 'shared' }
    })

    expect(migrated.llm_config.api_profiles).toEqual([
      profile('shared'),
      { ...vision, id: 'shared-qapp' }
    ])
    expect(migrated.plugin_config.imageInterrogationProfileId).toBe('shared-qapp')
  })

  it('drops a Quick App copy whose missing or empty fields add nothing to a fuller Agent profile', () => {
    const agent = profile('shared', { provider: 'openai', call_type: 'api', is_vision_model: true })
    const missing = {
      id: 'shared',
      model_name: 'gpt-5',
      base_url: 'https://relay.example/v1',
      api_key: 'key-shared'
    }
    const emptyFields = profile('shared', { provider: '', is_vision_model: false })
    const migrated = migrate({
      llm_config: { api_profiles: [agent] },
      plugin_config: { api_profiles: [missing, emptyFields] }
    })

    expect(migrated.llm_config.api_profiles).toEqual([agent])
  })

  it('compares array and object fields by content', () => {
    const agent = profile('shared', {
      backup_api_keys: ['first', 'second'],
      extra: { nested: { flag: true }, name: 'x' }
    })
    const same = migrate({
      llm_config: { api_profiles: [agent] },
      plugin_config: {
        api_profiles: [
          profile('shared', {
            backup_api_keys: ['first', 'second'],
            extra: { name: 'x', nested: { flag: true } }
          })
        ]
      }
    })
    expect(same.llm_config.api_profiles).toEqual([agent])

    const differentCopy = profile('shared', {
      backup_api_keys: ['first', 'second'],
      extra: { nested: { flag: false }, name: 'x' }
    })
    const different = migrate({
      llm_config: { api_profiles: [agent] },
      plugin_config: { api_profiles: [differentCopy] }
    })
    expect(different.llm_config.api_profiles).toEqual([
      agent,
      { ...differentCopy, id: 'shared-qapp' }
    ])
  })

  it('does not duplicate a hand-written profile without an id', () => {
    const { id: _id, ...withoutId } = profile('unused')
    const other = { ...withoutId, model_name: 'qwen' }
    const migrated = migrate({
      llm_config: { api_profiles: [withoutId, other] },
      plugin_config: { api_profiles: [withoutId, other, { ...withoutId, api_key: 'edited' }] }
    })

    expect(migrated.llm_config.api_profiles).toEqual([
      withoutId,
      other,
      { ...withoutId, api_key: 'edited' }
    ])
  })

  it('moves a Hunyuan chat profile that only Quick Apps had', () => {
    const hunyuan = profile('hunyuan', {
      model_name: 'hunyuan-turbos-latest',
      base_url: 'https://api.hunyuan.cloud.tencent.com/v1'
    })
    const migrated = migrate({
      llm_config: { api_profiles: [] },
      plugin_config: { api_profiles: [hunyuan] }
    })

    expect(migrated.llm_config.api_profiles).toEqual([hunyuan])
  })

  it('does not move profiles of removed features', () => {
    const migrated = migrate({
      llm_config: { api_profiles: [] },
      plugin_config: { api_profiles: [profile('kling', { provider: 'kling' })] }
    })

    expect(migrated.llm_config.api_profiles).toEqual([])
  })
})
