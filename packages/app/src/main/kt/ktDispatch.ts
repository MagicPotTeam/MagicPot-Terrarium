import type { LLMChatReq } from '@shared/api/svcLLMProxy'
import type { Config } from '@shared/config/config'
import { isOrdinaryGeneralTurn } from '../api/generalAssistant'
import {
  ensureAssistantWorkspaceState,
  getAssistantWorkspaceState,
  readAssistantContextSnapshot
} from '../assistantRuntime/workspace'
import type { AssistantRoute } from '../assistantRuntime/types'

export const KT_NEEDS_STREAM = 'KohakuTerrarium requires a streaming request.'
export const KT_NEEDS_AGENT_PANEL = 'KohakuTerrarium is only available in an Agent conversation.'
export const KT_NOT_REMOTE = 'KohakuTerrarium is not available while a remote LLM server is used.'

/** Before anything of the turn is set up. Only for requests marked for KohakuTerrarium. */
export function assertKtTurn(config: Config, req: LLMChatReq): void {
  if (config.project_trace_config?.enable_agent_kohakuterrarium !== true)
    throw new Error('KohakuTerrarium is turned off.')
  if (config.use_remote_llm) throw new Error(KT_NOT_REMOTE)
  if (!isOrdinaryGeneralTurn(req) || req.threadImageReview !== undefined)
    throw new Error('KohakuTerrarium only answers ordinary messages.')
}

/** The workspace MagicPot's own tools use for this conversation. */
export async function resolveKtWorkDir(route: AssistantRoute): Promise<string> {
  const snapshot = await readAssistantContextSnapshot(getAssistantWorkspaceState(route))
  const workspace = await ensureAssistantWorkspaceState(
    route,
    snapshot?.workspaceId?.trim() || undefined
  )
  return workspace.workspaceRootDir
}
