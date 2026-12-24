import { describe, expect, it } from 'vitest'
import { migrateConfig } from './index'
import { migratorRemovedMediaProfiles } from './migrator_removed_media_profiles'

describe('migratorRemovedMediaProfiles', () => {
  it('drops removed 3D, video and local model profiles and the aigc3d_config block', () => {
    const migrated = migratorRemovedMediaProfiles.migrate({
      aigc3d_config: { tencent_secret_id: 'id', tencent_secret_key: 'key' },
      llm_config: {
        api_profiles: [
          {
            id: 'agent',
            call_type: 'cliproxyapi',
            base_url: 'https://relay.example',
            api_key: 'k'
          },
          { id: 'local', call_type: 'local', local_model_path: 'C:/m.onnx', model_name: 'm' },
          {
            id: 'tripo',
            call_type: 'api',
            model_name: 'Tripo3D',
            base_url: 'https://api.tripo3d.ai/v2/openapi'
          },
          {
            id: 'hy3d',
            model_name: 'Hunyuan3D Pro',
            base_url: 'https://api.ai3d.cloud.tencent.com',
            tencent_secret_id: 'id'
          },
          {
            id: 'kling',
            provider: 'kling',
            model_use: 'video',
            model_name: 'kling-v3',
            api_secret: 's'
          },
          { id: 'seedance', provider: 'volcengine', model_name: 'doubao-seedance-1-0-pro-250528' }
        ]
      }
    }) as Record<string, unknown>

    expect(migrated).not.toHaveProperty('aigc3d_config')
    expect(migrated.llm_config).toEqual({
      api_profiles: [
        { id: 'agent', call_type: 'cliproxyapi', base_url: 'https://relay.example', api_key: 'k' }
      ]
    })
  })

  it('keeps a Hunyuan chat profile and its key', () => {
    const hunyuanChat = {
      id: 'hunyuan',
      call_type: 'api',
      model_name: 'hunyuan-turbos-latest',
      base_url: 'https://api.hunyuan.cloud.tencent.com/v1',
      api_key: 'k'
    }
    expect(
      migratorRemovedMediaProfiles.migrate({ llm_config: { api_profiles: [hunyuanChat] } })
    ).toEqual({ llm_config: { api_profiles: [hunyuanChat] } })
  })

  it('strips removed fields from kept profiles in both profile lists', () => {
    const migrated = migratorRemovedMediaProfiles.migrate({
      llm_config: {
        api_profiles: [
          { id: 'a', model_name: 'gpt-5', api_key: 'k', api_secret: 's', cos_bucket: 'b' }
        ]
      },
      plugin_config: {
        api_profiles: [{ id: 'b', model_name: 'gpt-5', api_key: 'k', local_model_path: '' }]
      }
    }) as { llm_config: unknown; plugin_config: unknown }

    expect(migrated.llm_config).toEqual({
      api_profiles: [{ id: 'a', model_name: 'gpt-5', api_key: 'k' }]
    })
    expect(migrated.plugin_config).toEqual({
      api_profiles: [{ id: 'b', model_name: 'gpt-5', api_key: 'k' }]
    })
  })

  it('runs as part of the config migration chain without failing on unknown keys', () => {
    const migrated = migrateConfig({
      aigc3d_config: { cos_bucket: 'b' },
      some_unknown_key: true
    }) as Record<string, unknown>

    expect(migrated).not.toHaveProperty('aigc3d_config')
    expect(migrated.some_unknown_key).toBe(true)
  })
})
