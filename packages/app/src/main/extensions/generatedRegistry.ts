import type { AgentThreadImageGenerator } from '../api/agentThreadImageTools'
import type { BaseApi } from '@shared/api'
import type { LLMChatReq, LLMChatResp, LLMListProfilesResp } from '@shared/api/svcLLMProxy'
import type { Config, LLMAPIProfile } from '@shared/config/config'
import type { ApiExtensionServices } from '@shared/api/extensionServices'
import type { LLMCli } from '@shared/llm'
import type { FetchImpl } from '@shared/llm/clients'
import {
  codexMainLlmProxyExtension,
  createCodexApiExtensionServices
} from './codexMainExtension'
import { tripoMainLlmProxyExtension } from './tripoMainExtension'

export type MainApiExtensionContextV1 = {
  baseApi: BaseApi
  getMainWindow?: () => Electron.BrowserWindow | null
}

export type MainLlmProxyExtensionContextV1 = {
  config: Config
  fetchImpl?: FetchImpl
  imageAttachmentLoader?: (
    url: URL,
    signal?: AbortSignal
  ) => Promise<{ blob: Blob; finalUrl?: URL }>
  requireImageAttachmentLoader?: boolean
  rawProfileId?: string
  requestedProfileId?: string
  signal?: AbortSignal
}

export type MainLlmProxyExtensionV1 = Readonly<{
  id: string
  /** MAIN-only selected image backend capability; never accepted from renderer credentials. */
  createThreadImageGenerator?: (
    request: LLMChatReq,
    options: MainLlmProxyExtensionContextV1
  ) => AgentThreadImageGenerator | undefined
  /** Separate from chat tools: the user explicitly selected a local Images service. */
  createExplicitThreadImageGenerator?: (
    request: LLMChatReq,
    options: MainLlmProxyExtensionContextV1
  ) => AgentThreadImageGenerator | undefined
  createCli?: (
    profile: LLMAPIProfile,
    options: MainLlmProxyExtensionContextV1
  ) => LLMCli | undefined
  handleChatRequest?: (
    req: LLMChatReq,
    options: MainLlmProxyExtensionContextV1
  ) => Promise<LLMChatResp | undefined> | LLMChatResp | undefined
  normalizeRequestedProfileId?: (profileId: string | undefined) => string | undefined
  transformListedProfiles?: (
    profiles: LLMListProfilesResp['profiles'],
    options: MainLlmProxyExtensionContextV1
  ) => Promise<LLMListProfilesResp['profiles']> | LLMListProfilesResp['profiles']
}>

export type MainApiExtensionServicesFactoryV1 = (
  context: MainApiExtensionContextV1
) => Partial<ApiExtensionServices> | undefined

export type MainHostExtensionApiV1 = Readonly<{
  apiServices: MainApiExtensionServicesFactoryV1[]
  llmProxy: MainLlmProxyExtensionV1[]
}>

export const mainHostExtensionApiV1: MainHostExtensionApiV1 = {
  apiServices: [
    (context) => createCodexApiExtensionServices(context) as Partial<ApiExtensionServices>
  ],
  llmProxy: [codexMainLlmProxyExtension, tripoMainLlmProxyExtension]
}

export const createApiExtensionServices = (
  context: MainApiExtensionContextV1
): ApiExtensionServices => {
  const services = mainHostExtensionApiV1.apiServices.reduce<Partial<ApiExtensionServices>>(
    (currentServices, createServices) => ({
      ...currentServices,
      ...createServices(context)
    }),
    {}
  )
  return services as ApiExtensionServices
}
