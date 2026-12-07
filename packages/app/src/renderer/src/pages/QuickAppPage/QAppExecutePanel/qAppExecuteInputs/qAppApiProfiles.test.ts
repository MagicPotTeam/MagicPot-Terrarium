import { describe, expect, it } from 'vitest'
import { DEFAULT_CONFIG } from '@shared/config/config'
import { findQAppApiProfile, getQAppApiProfiles } from './qAppApiProfiles'

describe('getQAppApiProfiles', () => {
  it('rejects explicit retired profiles instead of silently picking another API', () => {
    const kind = ['chat', 'gpt', '-web'].join('')
    const config = {
      ...DEFAULT_CONFIG,
      llm_config: {
        ...DEFAULT_CONFIG.llm_config,
        api_profiles: [
          {
            id: 'retired',
            call_type: kind,
            model_name: 'old-model',
            base_url: 'https://old.test/v1',
            api_key: 'old'
          },
          {
            id: 'normal',
            model_name: 'normal-model',
            base_url: 'https://api.test/v1',
            api_key: 'owned'
          }
        ]
      }
    }
    expect(() => findQAppApiProfile(config, { profileId: 'retired' })).toThrow('removed')
    expect(findQAppApiProfile(config)?.id).toBe('normal')
  })
  it('uses the Agent thread profiles and ignores stored plugin profiles', () => {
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
    // A saved id that only names a stored plugin profile falls back to the default.
    expect(findQAppApiProfile(config, { profileId: 'plugin' })?.id).toBe('agent')
  })

  it('selects the requested quick app profile id when it is configured', () => {
    const config = {
      ...DEFAULT_CONFIG,
      llm_config: {
        ...DEFAULT_CONFIG.llm_config,
        api_profiles: [
          {
            id: 'quick-text',
            model_name: 'quick-text-model',
            base_url: 'https://quick.example/v1',
            api_key: 'quick-text-key'
          },
          {
            id: 'quick-vision',
            model_name: 'quick-vision-model',
            base_url: 'https://quick-vision.example/v1',
            api_key: 'quick-vision-key',
            is_vision_model: true
          }
        ]
      }
    }

    expect(findQAppApiProfile(config, { profileId: 'quick-text' })?.id).toBe('quick-text')
  })

  it('falls back to a configured vision quick app profile when the selected profile cannot satisfy vision', () => {
    const config = {
      ...DEFAULT_CONFIG,
      llm_config: {
        ...DEFAULT_CONFIG.llm_config,
        api_profiles: [
          {
            id: 'quick-text',
            model_name: 'quick-text-model',
            base_url: 'https://quick.example/v1',
            api_key: 'quick-text-key'
          },
          {
            id: 'quick-vision',
            model_name: 'quick-vision-model',
            base_url: 'https://quick-vision.example/v1',
            api_key: 'quick-vision-key',
            is_vision_model: true
          }
        ]
      }
    }

    expect(
      findQAppApiProfile(config, {
        profileId: 'quick-text',
        needVisionModel: true
      })?.id
    ).toBe('quick-vision')
  })

  it('prefers a non-vision text quick app profile for generic quick app execution', () => {
    const config = {
      ...DEFAULT_CONFIG,
      llm_config: {
        ...DEFAULT_CONFIG.llm_config,
        api_profiles: [
          {
            id: 'quick-vision',
            model_name: 'quick-vision-model',
            base_url: 'https://quick-vision.example/v1',
            api_key: 'quick-vision-key',
            is_vision_model: true
          },
          {
            id: 'quick-text',
            model_name: 'quick-text-model',
            base_url: 'https://quick.example/v1',
            api_key: 'quick-text-key'
          }
        ]
      }
    }

    expect(findQAppApiProfile(config)?.id).toBe('quick-text')
  })

  it('treats Ollama quick app profiles without API keys as configured', () => {
    const config = {
      ...DEFAULT_CONFIG,
      llm_config: {
        ...DEFAULT_CONFIG.llm_config,
        api_profiles: [
          {
            id: 'quick-ollama',
            model_name: 'llama3.2',
            base_url: 'http://localhost:11434',
            api_key: '',
            is_ollama: true
          }
        ]
      }
    }

    expect(findQAppApiProfile(config)?.id).toBe('quick-ollama')
  })
})
