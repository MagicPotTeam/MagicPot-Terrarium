import React from 'react'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_CONFIG, type Config } from '@shared/config/config'
import PanelPlugin from './PanelPlugin'

let currentLanguage = 'en-US'

const buildEnglishTranslations = (): Record<string, string> => ({
  'quickapp_api.prompt_title': 'Quick App Prompt Input Settings',
  'quickapp_api.use_prompt_translation': 'Enable Quick App Prompt Translation',
  'quickapp_api.translation_model': 'Translation model',
  'quickapp_api.interrogation_model': 'Interrogation model',
  'quickapp_api.default_profile': 'Default Model',
  'quickapp_api.prompt_translation_system_prompt': 'System Prompt',
  'quickapp_api.prompt_translation_user_prompt': 'User Prompt',
  'quickapp_api.use_image_interrogation': 'Enable Quick App Image Interrogation',
  'quickapp_api.image_interrogation_system_prompt': 'System Prompt',
  'quickapp_api.image_interrogation_user_prompt': 'User Prompt'
})

let translations: Record<string, string> = buildEnglishTranslations()

const translate = (key: string, options?: Record<string, string | number | undefined>): string => {
  let template = translations[key]

  if (!template) {
    template = typeof options?.defaultValue === 'string' ? options.defaultValue : key
  }

  if (!options) {
    return template
  }

  return Object.entries(options).reduce((result, [name, value]) => {
    if (value === undefined) {
      return result
    }
    return result.replaceAll(`{{${name}}}`, String(value))
  }, template)
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: currentLanguage },
    t: translate
  })
}))

const buildAgentProfileSettings = (
  pluginConfig: Partial<Config['plugin_config']> = {}
): Config => ({
  ...DEFAULT_CONFIG,
  llm_config: {
    ...DEFAULT_CONFIG.llm_config,
    api_profiles: [
      {
        id: 'agent-text',
        model_name: 'Agent Text',
        base_url: 'https://agent.example/v1',
        api_key: 'agent-key',
        model_use: 'chat'
      },
      {
        id: 'agent-vision',
        model_name: 'Agent Vision',
        base_url: 'https://agent.example/v1',
        api_key: 'agent-key',
        model_use: 'vision'
      }
    ]
  },
  plugin_config: {
    ...DEFAULT_CONFIG.plugin_config!,
    usePromptTranslation: true,
    useImageInterrogation: true,
    api_profiles: [
      {
        id: 'stored-plugin',
        model_name: 'Stored Plugin Model',
        base_url: 'https://plugin.example/v1',
        api_key: 'plugin-key',
        is_vision_model: true
      }
    ],
    ...pluginConfig
  }
})

// The open menu is labelled by the same row label, so pick the select itself.
const getSelect = (selectLabel: string): HTMLElement =>
  screen
    .getAllByLabelText(selectLabel)
    .find((element) => element.getAttribute('role') === 'combobox')!

const openOptions = (selectLabel: string): HTMLElement[] => {
  fireEvent.mouseDown(getSelect(selectLabel))
  return within(screen.getAllByRole('listbox').at(-1)!).getAllByRole('option')
}

const selectedValue = (selectLabel: string): string | undefined =>
  getSelect(selectLabel).parentElement?.querySelector('input')?.value

describe('PanelPlugin', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    currentLanguage = 'en-US'
    translations = buildEnglishTranslations()
  })

  it('has no Quick App API profile list or duplicate-check settings', () => {
    render(<PanelPlugin settingsValue={buildAgentProfileSettings()} saveSettings={vi.fn()} />)

    expect(screen.queryByText('quickapp_api.api_profiles_section')).toBeNull()
    expect(screen.queryByText('quickapp_api.duplicate_check_title')).toBeNull()
    expect(screen.queryByText('Stored Plugin Model')).toBeNull()
  })

  it('lists Agent thread profiles for translation and only vision-capable ones for interrogation', () => {
    const saveSettings = vi.fn()
    render(<PanelPlugin settingsValue={buildAgentProfileSettings()} saveSettings={saveSettings} />)

    const interrogationOptions = openOptions('Interrogation model')
    expect(interrogationOptions.map((option) => option.textContent)).toEqual([
      'Default Model',
      'Agent Vision'
    ])
    fireEvent.click(interrogationOptions[1])
    expect(saveSettings).toHaveBeenCalledWith({
      plugin_config: { imageInterrogationProfileId: 'agent-vision' }
    })

    const translationOptions = openOptions('Translation model')
    expect(translationOptions.map((option) => option.textContent)).toEqual([
      'Default Model',
      'Agent Text',
      'Agent Vision'
    ])
    fireEvent.click(translationOptions[1])
    expect(saveSettings).toHaveBeenCalledWith({
      plugin_config: { promptTranslationProfileId: 'agent-text' }
    })
  })

  it('tells profiles with the same model name apart by their host', () => {
    const settings = buildAgentProfileSettings()
    settings.llm_config.api_profiles[1] = {
      ...settings.llm_config.api_profiles[1],
      model_name: 'Agent Text',
      base_url: 'https://quick.example/v1'
    }
    render(<PanelPlugin settingsValue={settings} saveSettings={vi.fn()} />)

    expect(openOptions('Interrogation model').map((option) => option.textContent)).toEqual([
      'Default Model',
      'Agent Text (quick.example)'
    ])
    expect(openOptions('Translation model').map((option) => option.textContent)).toEqual([
      'Default Model',
      'Agent Text (agent.example)',
      'Agent Text (quick.example)'
    ])
  })

  it('shows the default model for saved ids that no longer name an Agent profile', () => {
    render(
      <PanelPlugin
        settingsValue={buildAgentProfileSettings({
          promptTranslationProfileId: 'stored-plugin',
          imageInterrogationProfileId: 'agent-vision'
        })}
        saveSettings={vi.fn()}
      />
    )

    expect(selectedValue('Translation model')).toBe('')
    expect(getSelect('Translation model')).not.toHaveTextContent('Stored Plugin Model')
    expect(selectedValue('Interrogation model')).toBe('agent-vision')
    expect(getSelect('Interrogation model')).toHaveTextContent('Agent Vision')
  })

  it('saves quick app prompt translation system and user prompts separately', () => {
    const saveSettings = vi.fn()

    render(
      <PanelPlugin
        settingsValue={{
          ...DEFAULT_CONFIG,
          plugin_config: {
            ...DEFAULT_CONFIG.plugin_config!,
            api_profiles: [
              {
                id: 'quick-translate',
                model_name: 'Quick Translate',
                base_url: 'https://quick.example/v1',
                api_key: 'quick-key'
              }
            ]
          }
        }}
        saveSettings={saveSettings}
      />
    )

    // The prompt templates sit under the prompt section's Advanced disclosure.
    fireEvent.click(screen.getAllByRole('button', { name: 'settings.common.advanced' })[0])
    const systemPromptInput = screen.getAllByLabelText('System Prompt')[0]
    fireEvent.change(systemPromptInput, {
      target: { value: 'translation system prompt override' }
    })
    fireEvent.blur(systemPromptInput)

    const userPromptInput = screen.getAllByLabelText('User Prompt')[0]
    fireEvent.change(userPromptInput, {
      target: { value: 'translation user prompt override' }
    })
    fireEvent.blur(userPromptInput)

    expect(saveSettings).toHaveBeenCalledWith({
      plugin_config: { promptTranslationSystemPrompt: 'translation system prompt override' }
    })
    expect(saveSettings).toHaveBeenCalledWith({
      plugin_config: { promptTranslationUserPrompt: 'translation user prompt override' }
    })
  })

  it('saves quick app image interrogation system and user prompts separately', () => {
    const saveSettings = vi.fn()

    render(
      <PanelPlugin
        settingsValue={{
          ...DEFAULT_CONFIG,
          plugin_config: {
            ...DEFAULT_CONFIG.plugin_config!,
            api_profiles: [
              {
                id: 'quick-vision',
                model_name: 'Quick Vision',
                base_url: 'https://quick.example/v1',
                api_key: 'quick-key',
                is_vision_model: true
              }
            ]
          }
        }}
        saveSettings={saveSettings}
      />
    )

    // The prompt templates sit under the prompt section's Advanced disclosure.
    fireEvent.click(screen.getAllByRole('button', { name: 'settings.common.advanced' })[0])
    const systemPromptInput = screen.getAllByLabelText('System Prompt')[1]
    fireEvent.change(systemPromptInput, {
      target: { value: 'system prompt override' }
    })
    fireEvent.blur(systemPromptInput)

    const userPromptInput = screen.getAllByLabelText('User Prompt')[1]
    fireEvent.change(userPromptInput, {
      target: { value: 'user prompt override' }
    })
    fireEvent.blur(userPromptInput)

    expect(saveSettings).toHaveBeenCalledWith({
      plugin_config: { imageInterrogationSystemPrompt: 'system prompt override' }
    })
    expect(saveSettings).toHaveBeenCalledWith({
      plugin_config: { imageInterrogationUserPrompt: 'user prompt override' }
    })
  })
})
