import { describe, expect, it } from 'vitest'
import { DEFAULT_CONFIG } from './config'
import { getQAppApiProfiles, isVisionCapableApiProfile } from './apiProfileSelectors'

describe('apiProfileSelectors', () => {
  it('resolves quick app profiles from the Agent thread profiles and ignores stored plugin profiles', () => {
    const config = {
      ...DEFAULT_CONFIG,
      llm_config: {
        ...DEFAULT_CONFIG.llm_config,
        api_profiles: [
          {
            id: 'agent',
            model_name: 'agent-model',
            base_url: 'https://agent.example/v1',
            api_key: 'agent-key'
          }
        ]
      },
      plugin_config: {
        ...DEFAULT_CONFIG.plugin_config!,
        api_profiles: [
          {
            id: 'plugin',
            model_name: 'plugin-model',
            base_url: 'https://plugin.example/v1',
            api_key: 'plugin-key'
          }
        ]
      }
    }

    expect(getQAppApiProfiles(config).map((profile) => profile.id)).toEqual(['agent'])
  })

  it('returns no quick app profiles when only stored plugin profiles exist', () => {
    const config = {
      ...DEFAULT_CONFIG,
      llm_config: { ...DEFAULT_CONFIG.llm_config, api_profiles: [] },
      plugin_config: {
        ...DEFAULT_CONFIG.plugin_config!,
        api_profiles: [
          {
            id: 'plugin',
            model_name: 'plugin-model',
            base_url: 'https://plugin.example/v1',
            api_key: 'plugin-key'
          }
        ]
      }
    }

    expect(getQAppApiProfiles(config)).toEqual([])
  })

  it('treats explicit vision profiles as vision-capable for quick app prompt helpers', () => {
    expect(
      isVisionCapableApiProfile({
        id: 'openai-vision',
        model_name: 'gpt-5.4',
        base_url: 'https://api.openai.com/v1',
        api_key: 'sk-test',
        model_use: 'vision'
      })
    ).toBe(true)
  })
})
