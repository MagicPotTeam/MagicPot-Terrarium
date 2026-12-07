import type React from 'react'
import type { Config, LLMAPIProfile } from '@shared/config/config'
import type { ChatCapabilityProfile } from '@shared/llm'
import {
  rendererHostExtensionApiV1,
  type AgentApiProfileApplyCallTypeOptions,
  type AgentApiProfileCallTypeOption,
  type AgentApiProfileCallTypeOptions,
  type AgentApiProfileCardRenderOptions,
  type AgentApiProfileUi,
  type AgentApiProfileUiOptions
} from './generatedRegistry'

export type AssistantImageAutoSaveDirOptions = {
  config: Pick<Config, 'download_dir'>
  storageScope?: string
}

export const resolveRendererChatReasoningPreferenceKey = (
  profileId: string | null | undefined,
  profile: ChatCapabilityProfile | null | undefined,
  fallback: () => string | null
): string | null => {
  const extensionValue = rendererHostExtensionApiV1.chat?.resolveReasoningPreferenceKey?.(
    profileId,
    profile
  )
  if (extensionValue !== undefined) {
    return extensionValue
  }

  return fallback()
}

export const resolveRendererAssistantImageAutoSaveDir = (
  options: AssistantImageAutoSaveDirOptions,
  fallback: () => string | undefined
): string | undefined => {
  const extensionValue =
    rendererHostExtensionApiV1.chat?.resolveAssistantImageAutoSaveDir?.(options)
  if (extensionValue !== undefined) {
    return extensionValue
  }

  return fallback()
}

export const applyRendererAgentApiProfileCallType = (
  options: AgentApiProfileApplyCallTypeOptions,
  fallback: () => LLMAPIProfile
): LLMAPIProfile =>
  rendererHostExtensionApiV1.settings?.applyAgentApiProfileCallType?.(options) ?? fallback()

export const buildRendererAgentApiProfileCallTypeOptions = (
  options: AgentApiProfileCallTypeOptions,
  fallback: () => AgentApiProfileCallTypeOption[]
): AgentApiProfileCallTypeOption[] =>
  rendererHostExtensionApiV1.settings?.buildAgentApiProfileCallTypeOptions?.(options) ?? fallback()

export const resolveRendererAgentApiProfileUi = (
  options: AgentApiProfileUiOptions,
  fallback: () => AgentApiProfileUi
): AgentApiProfileUi =>
  rendererHostExtensionApiV1.settings?.resolveAgentApiProfileUi?.(options) ?? fallback()

export const renderRendererAgentApiProfileCardExtra = (
  options: AgentApiProfileCardRenderOptions,
  fallback: () => React.ReactNode = () => null
): React.ReactNode =>
  rendererHostExtensionApiV1.settings?.renderAgentApiProfileCardExtra?.(options) ?? fallback()
