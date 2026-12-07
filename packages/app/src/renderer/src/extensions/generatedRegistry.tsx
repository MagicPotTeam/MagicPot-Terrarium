import type React from 'react'
import type { Config, LLMAPIProfile } from '@shared/config/config'
import type { ChatCapabilityProfile } from '@shared/llm'
import { codexRendererExtension } from './codexRendererExtension'

export type AgentApiProfileCallTypeOption = {
  label: string
  value: string
}

export type AgentApiProfileCallTypeOptions = {
  baseOptions: AgentApiProfileCallTypeOption[]
  isChineseUi: boolean
  profile: LLMAPIProfile
}

export type AgentApiProfileApplyCallTypeOptions = {
  callType: string
  profile: LLMAPIProfile
}

export type AgentApiProfileUi = {
  apiKeyLabel?: string
  apiKeyPlaceholder?: string
  baseUrlPlaceholder?: string
  modelNameLabel?: string
  modelNamePlaceholder?: string
  showModelNameInput?: boolean
  showApiKeyInput?: boolean
  showBackupKeys?: boolean
  showBaseUrlInput?: boolean
}

export type AgentApiProfileUiOptions = {
  baseUi: AgentApiProfileUi
  isChineseUi: boolean
  profile: LLMAPIProfile
}

export type AgentApiProfileCardRenderOptions = {
  callTypeOptions: AgentApiProfileCallTypeOption[]
  /**
   * Whether the profile's row is open. A collapsed row keeps its card mounted (so work such as a
   * sign-in survives), so a card that shows live state reads it again when this turns true.
   * Undefined when the host has no collapsible rows.
   */
  expanded?: boolean
  isChineseUi: boolean
  onChangeCallType: (callType: string) => void
  onClone: (profile: LLMAPIProfile) => void
  onDelete: (profileId: string) => void
  onReplaceProfiles: (nextProfiles: LLMAPIProfile[]) => void
  onUpdate: (profileId: string, nextProfile: LLMAPIProfile) => void
  profile: LLMAPIProfile
  profiles: LLMAPIProfile[]
}

export type RendererHostExtensionApiV1 = {
  chat?: {
    discoverModelNames?: (
      profile: LLMAPIProfile
    ) => Promise<string[] | undefined> | string[] | undefined
    hasThreadImageTool?: (config: Config, profileId: string | null | undefined) => boolean
    resolveAssistantImageAutoSaveDir?: (options: {
      config: Pick<Config, 'download_dir'>
      storageScope?: string
    }) => string | undefined
    resolveReasoningPreferenceKey?: (
      profileId: string | null | undefined,
      profile?: ChatCapabilityProfile | null
    ) => string | null | undefined
  }
  settings?: {
    applyAgentApiProfileCallType?: (
      options: AgentApiProfileApplyCallTypeOptions
    ) => LLMAPIProfile | undefined
    buildAgentApiProfileCallTypeOptions?: (
      options: AgentApiProfileCallTypeOptions
    ) => AgentApiProfileCallTypeOption[] | undefined
    resolveAgentApiProfileUi?: (options: AgentApiProfileUiOptions) => AgentApiProfileUi | undefined
    renderAgentApiProfileCardExtra?: (options: AgentApiProfileCardRenderOptions) => React.ReactNode
  }
}

export const rendererHostExtensionApiV1: RendererHostExtensionApiV1 = {
  chat: {
    ...codexRendererExtension.chat
  },
  settings: {
    ...codexRendererExtension.settings
  }
}
