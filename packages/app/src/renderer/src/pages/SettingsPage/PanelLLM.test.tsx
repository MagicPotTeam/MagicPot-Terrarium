import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_CONFIG } from '@shared/config/config'
import { rendererHostExtensionApiV1 } from '@renderer/extensions/generatedRegistry'
import { useTranslation } from 'react-i18next'
import type { Config, LLMAPIProfile } from '@shared/config/config'
import {
  ApiProfilesSection,
  createEmptyCustomSkill,
  getCustomSkillValidationIssues
} from './PanelLLM'
import PanelLLM from './PanelLLM'

const showMessageBoxMock = vi.fn()
const notifyInfoMock = vi.fn(() => 'message-key')
const notifySuccessMock = vi.fn()
const notifyWarningMock = vi.fn()
const closeMessageMock = vi.fn()

let currentLanguage = 'en-US'
let translations: Record<string, string> = {
  'quickapp_api.open_quickapp_api': 'Open Quick App API',
  'llm.quickapp_api_hint_title': 'Quick App API lives in the plugin tab',
  'llm.quickapp_api_hint':
    'Quick Apps, prompt assistance, and image interrogation now use the separate Quick App API settings.',
  'llm.profile_title': 'Agent Thread Settings',
  'llm.model_name': 'Model Name',
  'llm.model_name_placeholder': 'Renderer Agent',
  'llm.base_url': 'Base URL',
  'llm.base_url_placeholder': 'https://example.com/v1',
  'llm.api_key': 'API Key',
  'llm.api_key_placeholder': 'sk-...',
  'llm.add_backup_key': 'Add Backup Key',
  'llm.backup_key': 'Backup Key',
  'llm.add_api_profile': 'Add API Profile'
}

type TranslationOptions = Record<string, unknown> & { defaultValue?: string }

const interpolateTranslation = (template: string, options?: TranslationOptions): string =>
  template.replace(/{{\s*(\w+)\s*}}/g, (_match, key: string) => {
    const value = options?.[key]
    return value === undefined || value === null ? '' : String(value)
  })

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: currentLanguage },
    t: (key: string, options?: TranslationOptions) =>
      interpolateTranslation(translations[key] ?? options?.defaultValue ?? key, options)
  })
}))

vi.mock('@renderer/utils/windowUtils', () => ({
  api: () => ({
    svcDialog: {
      showMessageBox: showMessageBoxMock
    }
  })
}))

vi.mock('@renderer/hooks/useMessage', () => ({
  useMessage: () => ({
    notifyInfo: notifyInfoMock,
    notifySuccess: notifySuccessMock,
    notifyWarning: notifyWarningMock,
    closeMessage: closeMessageMock
  })
}))

const buildSettingsWithProfile = (profile: Record<string, unknown>) => ({
  ...DEFAULT_CONFIG,
  llm_config: {
    ...DEFAULT_CONFIG.llm_config,
    api_profiles: [
      {
        id: 'profile-1',
        model_name: 'Demo Model',
        base_url: 'https://example.com/v1',
        api_key: 'sk-test',
        ...profile
      }
    ]
  }
})

/** The profile list on its own, without the rest of the Agent settings panel. */
const PluginProfilesPanel = ({
  settingsValue,
  saveSettings
}: {
  settingsValue: Pick<Config, 'llm_config'>
  saveSettings: (value: { llm_config: { api_profiles: LLMAPIProfile[] } }) => void
  onSelectTab?: unknown
}) => {
  const { t, i18n } = useTranslation()
  const profiles = settingsValue.llm_config.api_profiles
  const save = (api_profiles: LLMAPIProfile[]) => saveSettings({ llm_config: { api_profiles } })
  return (
    <ApiProfilesSection
      onAdd={vi.fn()}
      onClone={vi.fn()}
      onDelete={vi.fn()}
      onReplaceProfiles={save}
      onUpdate={(id, next) => save(profiles.map((profile) => (profile.id === id ? next : profile)))}
      isChineseUi={i18n.language.startsWith('zh')}
      profiles={profiles}
      t={t as never}
    />
  )
}

beforeEach(() => {
  currentLanguage = 'en-US'
  translations = {
    'quickapp_api.open_quickapp_api': 'Open Quick App API',
    'llm.quickapp_api_hint_title': 'Quick App API lives in the plugin tab',
    'llm.quickapp_api_hint':
      'Quick Apps, prompt assistance, and image interrogation now use the separate Quick App API settings.',
    'llm.profile_title': 'Agent Thread Settings',
    'llm.image_model_selected_automatically':
      'Image models are selected automatically. Enter a chat model here.',
    'llm.model_name': 'Model Name',
    'llm.model_name_placeholder': 'Renderer Agent',
    'llm.base_url': 'Base URL',
    'llm.base_url_placeholder': 'https://example.com/v1',
    'llm.api_key': 'API Key',
    'llm.api_key_placeholder': 'sk-...',
    'llm.add_backup_key': 'Add Backup Key',
    'llm.backup_key': 'Backup Key',
    'llm.add_api_profile': 'Add API Profile'
  }
  delete rendererHostExtensionApiV1.chat
  delete rendererHostExtensionApiV1.settings
  vi.clearAllMocks()
})

describe('PanelLLM custom skill validation', () => {
  it('marks empty normal skills as incomplete', () => {
    const issues = getCustomSkillValidationIssues(createEmptyCustomSkill())

    expect(issues).toEqual([
      'Category is required.',
      'Skill Name is required.',
      'Prompt is required.'
    ])
  })

  it('requires an API address for agent skills', () => {
    const issues = getCustomSkillValidationIssues({
      ...createEmptyCustomSkill(),
      category: 'Ops',
      skillName: 'Renderer Agent',
      prompt: 'Route the task',
      type: 'agent'
    })

    expect(issues).toEqual(['Agent skills require an API Address.'])
  })
})

describe('PanelLLM Agent API settings', () => {
  it('marks retired browser profiles unavailable without rewriting or deleting them', () => {
    const kind = ['chat', 'gpt', '-web-playwright'].join('')
    const settings = buildSettingsWithProfile({ call_type: kind, model_name: kind })
    const before = JSON.stringify(settings)
    const saveSettings = vi.fn()
    render(<PanelLLM settingsValue={settings} saveSettings={saveSettings} onSelectTab={vi.fn()} />)
    expect(screen.getByRole('alert')).toHaveTextContent('llm.retired_provider_notice')
    expect(saveSettings).not.toHaveBeenCalled()
    expect(JSON.stringify(settings)).toBe(before)
    fireEvent.mouseDown(screen.getByLabelText('Call Type'))
    for (const option of screen.getAllByRole('option'))
      expect(option.getAttribute('data-value')).not.toBe(kind)
  })
  it('hides custom skills and removes the Quick App API prompt', () => {
    render(<PanelLLM settingsValue={DEFAULT_CONFIG} saveSettings={vi.fn()} />)

    expect(screen.queryByText('Custom Skills')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Open Quick App API' })).toBeNull()
  })

  it('renders the call-type select without exposing capability, protocol or deployment overrides', () => {
    render(
      <PluginProfilesPanel
        settingsValue={buildSettingsWithProfile({})}
        saveSettings={vi.fn()}
        onSelectTab={vi.fn()}
      />
    )

    expect(screen.getByLabelText('Call Type')).toBeInTheDocument()
    expect(screen.queryByLabelText('Capability')).toBeNull()
    expect(screen.getByLabelText('Model Name')).toBeInTheDocument()
    expect(screen.queryByText('Protocol')).toBeNull()
    expect(screen.queryByText('Cloud / Local')).toBeNull()
  })

  it('routes Agent API settings through renderer extension seams', () => {
    const saveSettings = vi.fn()
    rendererHostExtensionApiV1.settings = {
      applyAgentApiProfileCallType: ({ callType, profile }) =>
        callType === 'cliproxyapi'
          ? {
              ...profile,
              call_type: 'cliproxyapi',
              base_url: 'https://api.openai.com/v1',
              api_key: ''
            }
          : undefined,
      renderAgentApiProfileCardExtra: () => <div>Extension settings loaded</div>,
      resolveAgentApiProfileUi: ({ baseUi }) => ({
        ...baseUi,
        modelNamePlaceholder: 'extension-model',
        showBaseUrlInput: false
      })
    }

    render(
      <PluginProfilesPanel
        settingsValue={buildSettingsWithProfile({})}
        saveSettings={saveSettings}
        onSelectTab={vi.fn()}
      />
    )

    expect(screen.queryByLabelText('Base URL')).toBeNull()
    expect(screen.getByText('Extension settings loaded')).toBeInTheDocument()

    fireEvent.mouseDown(screen.getByLabelText('Call Type'))
    fireEvent.click(screen.getByRole('option', { name: 'sub2api/newapi' }))

    expect(saveSettings).toHaveBeenLastCalledWith({
      llm_config: {
        api_profiles: [
          expect.objectContaining({
            id: 'profile-1',
            call_type: 'cliproxyapi',
            base_url: 'https://api.openai.com/v1',
            api_key: ''
          })
        ]
      }
    })
  })

  it('lets renderer extension extras replace the full Agent API profile list', () => {
    const saveSettings = vi.fn()
    rendererHostExtensionApiV1.settings = {
      buildAgentApiProfileCallTypeOptions: ({ baseOptions }) => [
        ...baseOptions,
        { label: 'Codex', value: 'codex' }
      ],
      renderAgentApiProfileCardExtra: ({ onReplaceProfiles, profiles }) => (
        <button
          type="button"
          onClick={() =>
            onReplaceProfiles(
              profiles.map((profile) => ({
                ...profile,
                api_key: '',
                auth_mode: undefined,
                call_type: undefined
              }))
            )
          }
        >
          Extension disconnect all
        </button>
      )
    }

    render(
      <PanelLLM
        settingsValue={{
          ...DEFAULT_CONFIG,
          llm_config: {
            ...DEFAULT_CONFIG.llm_config,
            api_profiles: [
              {
                id: 'codex-oauth',
                model_name: 'Codex OAuth',
                base_url: 'https://api.openai.com/v1',
                api_key: '',
                auth_mode: 'codex_oauth',
                call_type: 'codex'
              },
              {
                id: 'codex-call-type',
                model_name: 'Codex Call Type',
                base_url: 'https://api.openai.com/v1',
                api_key: 'codex-token',
                call_type: 'codex'
              }
            ]
          }
        }}
        saveSettings={saveSettings}
        onSelectTab={vi.fn()}
      />
    )

    // Two profiles start collapsed: open the first one to reach its extension extra.
    fireEvent.click(screen.getByRole('button', { name: /^Codex OAuth/ }))
    fireEvent.click(screen.getAllByRole('button', { name: 'Extension disconnect all' })[0])

    expect(saveSettings).toHaveBeenLastCalledWith({
      llm_config: {
        api_profiles: [
          expect.objectContaining({
            id: 'codex-oauth',
            api_key: '',
            auth_mode: undefined,
            call_type: undefined
          }),
          expect.objectContaining({
            id: 'codex-call-type',
            api_key: '',
            auth_mode: undefined,
            call_type: undefined
          })
        ]
      }
    })
  })

  it('shows no capability row for image-only API profiles and preserves their backend configuration', () => {
    const settings = buildSettingsWithProfile({
      id: 'image-profile',
      model_name: 'legacy-endpoint',
      model_use: 'chat',
      api_mode: 'images',
      base_url: 'https://images.example.com/v1',
      api_key: 'image-backend-key'
    })
    const saveSettings = vi.fn()

    render(<PanelLLM settingsValue={settings} saveSettings={saveSettings} />)

    expect(screen.queryByLabelText('Model Name')).not.toBeInTheDocument()
    expect(screen.getByLabelText('Base URL')).toHaveValue('https://images.example.com/v1')
    expect(screen.queryByLabelText('Capability')).toBeNull()
    // The capability explanation stays visible without the row.
    expect(screen.getByText('llm.image_service_not_chat_model')).toBeInTheDocument()
    expect(saveSettings).not.toHaveBeenCalled()
    expect(settings.llm_config.api_profiles[0]).toMatchObject({
      model_name: 'legacy-endpoint',
      model_use: 'chat',
      api_mode: 'images',
      base_url: 'https://images.example.com/v1',
      api_key: 'image-backend-key'
    })
  })

  it.each(['default', 'chat', 'vision'])(
    'does not save an image-only model name with %s capability',
    (model_use) => {
      const saveSettings = vi.fn()
      render(
        <PanelLLM
          settingsValue={buildSettingsWithProfile({
            model_use,
            codex_image_profile_id: 'existing-backend'
          })}
          saveSettings={saveSettings}
        />
      )

      const modelName = screen.getByLabelText('Model Name')
      fireEvent.change(modelName, { target: { value: 'gpt-image-2.5-sunburst' } })
      fireEvent.blur(modelName)

      expect(notifyWarningMock).toHaveBeenCalledWith(
        expect.stringMatching(/Image models are selected automatically/)
      )
      expect(screen.getByLabelText('Model Name')).toHaveValue('Demo Model')
      expect(saveSettings).not.toHaveBeenCalled()
    }
  )

  it('does not expose a capability choice for a legacy profile named after an image-only model', () => {
    const saveSettings = vi.fn()
    render(
      <PanelLLM
        settingsValue={buildSettingsWithProfile({
          model_name: 'gpt-image-2.5-sunburst',
          model_use: 'chat'
        })}
        saveSettings={saveSettings}
      />
    )

    expect(screen.queryByLabelText('Model Name')).not.toBeInTheDocument()
    expect(screen.queryByText('gpt-image-2.5-sunburst')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Capability')).toBeNull()
    expect(screen.queryByRole('option', { name: 'Chat' })).toBeNull()
    expect(saveSettings).not.toHaveBeenCalled()
  })

  it('keeps a stored capability without a capability row and still names it in the summary', () => {
    const saveSettings = vi.fn()
    render(
      <PanelLLM
        settingsValue={buildSettingsWithProfile({
          model_name: 'qwen2.5-vl-7b-instruct',
          model_use: 'vision'
        })}
        saveSettings={saveSettings}
      />
    )
    expect(screen.queryByLabelText('Capability')).toBeNull()
    expect(screen.getByText(/API Model · Vision/)).toBeInTheDocument()
    expect(screen.getByLabelText('Model Name')).toHaveValue('qwen2.5-vl-7b-instruct')
    expect(saveSettings).not.toHaveBeenCalled()
  })

  it('offers sub2api/newapi to other call types, then shows only Base URL and API Key', () => {
    const saveSettings = vi.fn()
    rendererHostExtensionApiV1.settings = {
      applyAgentApiProfileCallType: ({ callType, profile }) =>
        callType === 'cliproxyapi'
          ? { ...profile, call_type: 'cliproxyapi', model_use: 'agent' }
          : undefined,
      buildAgentApiProfileCallTypeOptions: ({ baseOptions }) => [
        baseOptions[0],
        { label: 'CLIProxyAPI/Codex', value: 'cliproxyapi' },
        { label: 'Codex', value: 'codex' },
        ...baseOptions.slice(1)
      ]
    }
    const { unmount } = render(
      <PanelLLM settingsValue={buildSettingsWithProfile({})} saveSettings={saveSettings} />
    )
    expect(screen.getByText(/^API Model$/)).toBeInTheDocument()
    fireEvent.mouseDown(screen.getByLabelText('Call Type'))
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
      'sub2api/newapi',
      'API Model'
    ])
    fireEvent.click(screen.getByRole('option', { name: 'sub2api/newapi' }))
    const saved = saveSettings.mock.lastCall?.[0].llm_config.api_profiles[0]
    expect(saved).toMatchObject({ id: 'profile-1', call_type: 'cliproxyapi', model_use: 'agent' })

    unmount()
    render(<PanelLLM settingsValue={buildSettingsWithProfile(saved)} saveSettings={saveSettings} />)
    // A sub2api/newapi profile has no call type row and no call type in its summary.
    expect(screen.queryByLabelText('Call Type')).toBeNull()
    expect(screen.getByText(/^General Agent$/)).toBeInTheDocument()
    expect(screen.getByLabelText('Base URL')).toBeInTheDocument()
    expect(screen.getByLabelText('API Key')).toBeInTheDocument()
    expect(screen.queryByText(/sub2api\/newapi/)).toBeNull()
    expect(screen.queryByText('CLIProxyAPI/Codex')).toBeNull()
  })

  it('creates new Agent profiles as sub2api/newapi general-agent profiles through the call-type seam', () => {
    const saveSettings = vi.fn()
    const applied: string[] = []
    rendererHostExtensionApiV1.settings = {
      applyAgentApiProfileCallType: ({ callType, profile }) => {
        applied.push(callType)
        return { ...profile, call_type: 'cliproxyapi', model_use: 'agent', is_vision_model: true }
      }
    }

    render(
      <PanelLLM settingsValue={DEFAULT_CONFIG} saveSettings={saveSettings} onSelectTab={vi.fn()} />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Add API Profile' }))

    expect(saveSettings).toHaveBeenLastCalledWith({
      llm_config: {
        api_profiles: [
          expect.objectContaining({
            provider: 'default',
            call_type: 'cliproxyapi',
            model_use: 'agent',
            is_vision_model: true
          })
        ]
      }
    })
    expect(applied).toEqual(['cliproxyapi'])
  })

  it('persists API address and key changes immediately without waiting for blur', () => {
    const saveSettings = vi.fn()
    rendererHostExtensionApiV1.settings = {
      buildAgentApiProfileCallTypeOptions: ({ baseOptions }) => [
        ...baseOptions,
        { label: 'CLIProxyAPI/Codex', value: 'cliproxyapi' }
      ],
      resolveAgentApiProfileUi: ({ baseUi, profile }) =>
        profile.call_type === 'cliproxyapi'
          ? {
              ...baseUi,
              apiKeyLabel: 'CLIProxyAPI API Key',
              showModelNameInput: false,
              showApiKeyInput: true,
              showBaseUrlInput: true
            }
          : undefined
    }

    const { unmount } = render(
      <PanelLLM
        settingsValue={buildSettingsWithProfile({
          model_name: '',
          base_url: '',
          api_key: '',
          call_type: 'cliproxyapi'
        })}
        saveSettings={saveSettings}
      />
    )

    fireEvent.change(screen.getByLabelText('Base URL'), {
      target: { value: 'https://proxy.example.test/v1' }
    })
    expect(saveSettings).toHaveBeenLastCalledWith({
      llm_config: {
        api_profiles: [
          expect.objectContaining({
            id: 'profile-1',
            base_url: 'https://proxy.example.test/v1',
            api_key: ''
          })
        ]
      }
    })

    fireEvent.change(screen.getByLabelText('API Key'), {
      target: { value: 'proxy-secret' }
    })
    expect(saveSettings).toHaveBeenLastCalledWith({
      llm_config: {
        api_profiles: [
          expect.objectContaining({
            id: 'profile-1',
            base_url: 'https://proxy.example.test/v1',
            api_key: 'proxy-secret'
          })
        ]
      }
    })

    unmount()
    expect(saveSettings).toHaveBeenCalledTimes(2)
  })

  it('clears old protocol overrides when the API address is edited', () => {
    const saveSettings = vi.fn()

    render(
      <PanelLLM
        settingsValue={buildSettingsWithProfile({
          model_name: 'Gemini Demo',
          base_url: 'https://example.com/v1',
          api_key: 'sk-test',
          deployment: 'cloud',
          provider: 'gemini'
        })}
        saveSettings={saveSettings}
      />
    )

    fireEvent.change(screen.getByLabelText('Base URL'), {
      target: { value: 'https://generativelanguage.googleapis.com/v1beta' }
    })
    fireEvent.blur(screen.getByLabelText('Base URL'))

    expect(saveSettings).toHaveBeenLastCalledWith({
      llm_config: {
        api_profiles: [
          {
            id: 'profile-1',
            model_name: 'Gemini Demo',
            base_url: 'https://generativelanguage.googleapis.com/v1beta',
            api_key: 'sk-test',
            provider: 'default',
            is_ollama: false
          }
        ]
      }
    })
  })

  it('infers local mode from a localhost API address without keeping the old deployment flag', () => {
    const saveSettings = vi.fn()

    render(
      <PanelLLM
        settingsValue={buildSettingsWithProfile({
          model_name: 'Gemini Demo',
          base_url: '',
          api_key: '',
          deployment: 'cloud',
          provider: 'gemini'
        })}
        saveSettings={saveSettings}
      />
    )

    fireEvent.change(screen.getByLabelText('Base URL'), {
      target: { value: 'http://127.0.0.1:8000/v1' }
    })
    fireEvent.blur(screen.getByLabelText('Base URL'))

    expect(saveSettings).toHaveBeenLastCalledWith({
      llm_config: {
        api_profiles: [
          {
            id: 'profile-1',
            model_name: 'Gemini Demo',
            base_url: 'http://127.0.0.1:8000/v1',
            api_key: '',
            provider: 'default',
            is_ollama: false
          }
        ]
      }
    })
  })

  it('does not show recommended model dropdown options for API call type profiles', () => {
    render(
      <PanelLLM
        settingsValue={buildSettingsWithProfile({
          model_name: 'GLM-4.6V-Flash',
          base_url: 'https://open.bigmodel.cn/api/paas/v4',
          api_key: 'glm-key'
        })}
        saveSettings={vi.fn()}
        onSelectTab={vi.fn()}
      />
    )

    const modelNameInput = screen.getByLabelText('Model Name')
    fireEvent.focus(modelNameInput)
    fireEvent.keyDown(modelNameInput, { key: 'ArrowDown' })

    expect(screen.queryByRole('listbox')).toBeNull()
    expect(screen.queryByRole('option', { name: 'gpt-5.4' })).toBeNull()
  })

  it('does not render the Quick App API button in Chinese either', () => {
    currentLanguage = 'zh-CN'
    translations = {
      'llm.quickapp_api_hint_title': 'Quick App API lives in the plugin tab',
      'llm.quickapp_api_hint':
        'Quick Apps, prompt assistance, and image interrogation now use the separate Quick App API settings.'
    }

    render(<PanelLLM settingsValue={DEFAULT_CONFIG} saveSettings={vi.fn()} />)

    expect(screen.queryByRole('button', { name: '打开快应用 API' })).toBeNull()

    currentLanguage = 'en-US'
    translations = {
      'quickapp_api.open_quickapp_api': 'Open Quick App API',
      'llm.quickapp_api_hint_title': 'Quick App API lives in the plugin tab',
      'llm.quickapp_api_hint':
        'Quick Apps, prompt assistance, and image interrogation now use the separate Quick App API settings.',
      'llm.profile_title': 'Agent Thread Settings',
      'llm.model_name': 'Model Name',
      'llm.model_name_placeholder': 'Renderer Agent',
      'llm.base_url': 'Base URL',
      'llm.base_url_placeholder': 'https://example.com/v1',
      'llm.api_key': 'API Key',
      'llm.api_key_placeholder': 'sk-...',
      'llm.add_backup_key': 'Add Backup Key',
      'llm.backup_key': 'Backup Key',
      'llm.add_api_profile': 'Add API Profile'
    }
  })
})
