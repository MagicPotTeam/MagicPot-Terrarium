import { describe, expect, it } from 'vitest'
import { DEFAULT_CONFIG } from './config'
import {
  getApiProfileLabels,
  getQAppApiProfiles,
  isVisionCapableApiProfile
} from './apiProfileSelectors'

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

  it('gives every profile its own label', () => {
    const profile = (model_name: string, base_url: string) => ({
      id: `${model_name}-${base_url}`,
      model_name,
      base_url,
      api_key: 'key'
    })

    expect(
      getApiProfileLabels([
        profile('only', 'https://a.example/v1'),
        profile('gpt-5', 'https://a.example:8443/v1'),
        profile('gpt-5', 'https://b.example/v1'),
        profile('gpt-5', 'https://b.example/v1'),
        profile('gpt-5', ''),
        profile('', 'https://a.example/v1')
      ])
    ).toEqual([
      'only',
      'gpt-5 (a.example:8443)',
      'gpt-5 (b.example)',
      'gpt-5 (b.example) #2',
      'gpt-5',
      'Unnamed Model'
    ])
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
