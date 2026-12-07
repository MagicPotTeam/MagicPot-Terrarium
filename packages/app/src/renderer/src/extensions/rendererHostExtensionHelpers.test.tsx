import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Config, LLMAPIProfile } from '@shared/config/config'
import { rendererHostExtensionApiV1 } from './generatedRegistry'
import {
  applyRendererAgentApiProfileCallType,
  buildRendererAgentApiProfileCallTypeOptions,
  renderRendererAgentApiProfileCardExtra,
  resolveRendererAgentApiProfileUi,
  resolveRendererAssistantImageAutoSaveDir,
  resolveRendererChatReasoningPreferenceKey
} from './rendererHostExtensionHelpers'

const createProfile = (id: string, modelName = id): LLMAPIProfile =>
  ({
    id,
    model_name: modelName,
    api_key: '',
    base_url: 'https://example.invalid/v1',
    provider: 'default',
    model_use: 'default',
    is_ollama: false,
    is_vision_model: false,
    is_ocr_model: false
  }) as LLMAPIProfile

const config = { download_dir: 'C:/MagicPot/Projects' } as Config

const initialChat = rendererHostExtensionApiV1.chat
const initialSettings = rendererHostExtensionApiV1.settings

beforeEach(() => {
  delete rendererHostExtensionApiV1.chat
  delete rendererHostExtensionApiV1.settings
})

afterEach(() => {
  rendererHostExtensionApiV1.chat = initialChat
  rendererHostExtensionApiV1.settings = initialSettings
})

describe('renderer HostExtensionApi helper fallbacks', () => {
  it('uses chat fallback semantics only when an extension does not handle the value', () => {
    const reasoningFallback = vi.fn(() => 'fallback-key')
    expect(resolveRendererChatReasoningPreferenceKey('profile-a', null, reasoningFallback)).toBe(
      'fallback-key'
    )
    expect(reasoningFallback).toHaveBeenCalledTimes(1)

    reasoningFallback.mockClear()
    rendererHostExtensionApiV1.chat = {
      resolveReasoningPreferenceKey: () => 'extension-key'
    }
    expect(resolveRendererChatReasoningPreferenceKey('profile-a', null, reasoningFallback)).toBe(
      'extension-key'
    )
    expect(reasoningFallback).not.toHaveBeenCalled()

    rendererHostExtensionApiV1.chat = {
      resolveReasoningPreferenceKey: () => null
    }
    expect(
      resolveRendererChatReasoningPreferenceKey('profile-a', null, reasoningFallback)
    ).toBeNull()
    expect(reasoningFallback).not.toHaveBeenCalled()

    rendererHostExtensionApiV1.chat = {
      resolveReasoningPreferenceKey: () => undefined
    }
    expect(resolveRendererChatReasoningPreferenceKey('profile-a', null, reasoningFallback)).toBe(
      'fallback-key'
    )
    expect(reasoningFallback).toHaveBeenCalledTimes(1)
  })

  it('uses assistant image auto-save fallback only when the chat extension returns undefined', () => {
    const fallback = vi.fn(() => 'C:/MagicPot/AutoSave/Agent')
    const options = { config, storageScope: 'project-1.chat' }

    expect(resolveRendererAssistantImageAutoSaveDir(options, fallback)).toBe(
      'C:/MagicPot/AutoSave/Agent'
    )
    expect(fallback).toHaveBeenCalledTimes(1)

    fallback.mockClear()
    rendererHostExtensionApiV1.chat = {
      resolveAssistantImageAutoSaveDir: () => 'C:/ExtensionRoot/AutoSave/Agent'
    }
    expect(resolveRendererAssistantImageAutoSaveDir(options, fallback)).toBe(
      'C:/ExtensionRoot/AutoSave/Agent'
    )
    expect(fallback).not.toHaveBeenCalled()
  })

  it('uses settings fallback semantics for agent profile hooks', () => {
    const profile = createProfile('agent-profile')
    const extensionProfile = { ...profile, call_type: 'extension' }
    const baseOptions = [{ label: 'API Model', value: 'api' }]
    const extensionOptions = [...baseOptions, { label: 'Extension', value: 'extension' }]
    const baseUi = {
      showApiKeyInput: true,
      showBackupKeys: true,
      showBaseUrlInput: true
    }
    const extensionUi = { ...baseUi, showApiKeyInput: false }
    const fallbackProfile = vi.fn(() => profile)
    const optionsFallback = vi.fn(() => baseOptions)
    const uiFallback = vi.fn(() => baseUi)
    const extraFallback = vi.fn(() => 'fallback-extra')

    expect(
      applyRendererAgentApiProfileCallType({ callType: 'api', profile }, fallbackProfile)
    ).toBe(profile)
    expect(
      buildRendererAgentApiProfileCallTypeOptions(
        { baseOptions, isChineseUi: false, profile },
        optionsFallback
      )
    ).toBe(baseOptions)
    expect(
      resolveRendererAgentApiProfileUi({ baseUi, isChineseUi: false, profile }, uiFallback)
    ).toBe(baseUi)
    expect(
      renderRendererAgentApiProfileCardExtra(
        {
          callTypeOptions: baseOptions,
          isChineseUi: false,
          onChangeCallType: vi.fn(),
          onClone: vi.fn(),
          onDelete: vi.fn(),
          onReplaceProfiles: vi.fn(),
          onUpdate: vi.fn(),
          profile,
          profiles: [profile]
        },
        extraFallback
      )
    ).toBe('fallback-extra')

    rendererHostExtensionApiV1.settings = {
      applyAgentApiProfileCallType: () => extensionProfile,
      buildAgentApiProfileCallTypeOptions: () => extensionOptions,
      resolveAgentApiProfileUi: () => extensionUi,
      renderAgentApiProfileCardExtra: () => 'extension-extra'
    }

    fallbackProfile.mockClear()
    optionsFallback.mockClear()
    uiFallback.mockClear()
    extraFallback.mockClear()

    expect(
      applyRendererAgentApiProfileCallType({ callType: 'extension', profile }, fallbackProfile)
    ).toBe(extensionProfile)
    expect(
      buildRendererAgentApiProfileCallTypeOptions(
        { baseOptions, isChineseUi: false, profile },
        optionsFallback
      )
    ).toBe(extensionOptions)
    expect(
      resolveRendererAgentApiProfileUi({ baseUi, isChineseUi: false, profile }, uiFallback)
    ).toBe(extensionUi)
    expect(
      renderRendererAgentApiProfileCardExtra(
        {
          callTypeOptions: extensionOptions,
          isChineseUi: false,
          onChangeCallType: vi.fn(),
          onClone: vi.fn(),
          onDelete: vi.fn(),
          onReplaceProfiles: vi.fn(),
          onUpdate: vi.fn(),
          profile,
          profiles: [profile]
        },
        extraFallback
      )
    ).toBe('extension-extra')

    expect(fallbackProfile).not.toHaveBeenCalled()
    expect(optionsFallback).not.toHaveBeenCalled()
    expect(uiFallback).not.toHaveBeenCalled()
    expect(extraFallback).not.toHaveBeenCalled()
  })
})
