import { AGENT_LOCAL_FILE_ERRORS, type AgentLocalFileErrorCode } from '@shared/api/svcAgentLocalFiles'
import type { ToolHistoryEntry } from '@shared/llm/types'

// Prefer the wire code. Electron invoke and local chat stream terminals can lose it;
// recognize only a complete, fixed public message, never a substring of an exception.
export function localFileErrorCode(error: unknown): AgentLocalFileErrorCode | undefined {
  if (!error || typeof error !== 'object') return undefined
  const code: unknown = Object.getOwnPropertyDescriptor(error, 'code')?.value
  if (code !== undefined) {
    return typeof code === 'string' && Object.hasOwn(AGENT_LOCAL_FILE_ERRORS, code)
      ? (code as AgentLocalFileErrorCode)
      : undefined
  }
  const message: unknown = Object.getOwnPropertyDescriptor(error, 'message')?.value
  if (typeof message !== 'string') return undefined
  const detail = message
    .replace(/^Error invoking remote method '(?:svcAgentLocalFiles\.(?:setScope|choose|read|list|revoke|cancel)|svcLLMProxy\.chat(?:Stream)?)':\s*/, '')
    .replace(/^(?:AgentLocalFileError|Error):\s*/, '')
  return (Object.keys(AGENT_LOCAL_FILE_ERRORS) as AgentLocalFileErrorCode[]).find(
    (key) => AGENT_LOCAL_FILE_ERRORS[key] === detail
  )
}

/** Project the failed read for UI/storage, not for checkpoint validation. Keep its actual
 * status and other tools' receipts; neither the arguments nor a rejected read are output. */
export function redactChangedReadHistory(
  history: ToolHistoryEntry[] | undefined,
  hint: string | undefined,
  terminalFileChanged = false
): ToolHistoryEntry[] | undefined {
  if (!hint) return history
  return history?.map((entry) => {
    if (entry.toolName !== 'files.read' || (entry.status !== 'failed' && entry.status !== 'running'))
      return entry
    if (!terminalFileChanged && entry.error !== AGENT_LOCAL_FILE_ERRORS.FILE_CHANGED) return entry
    return {
      runId: entry.runId,
      toolCallId: entry.toolCallId,
      toolName: entry.toolName,
      status: entry.status,
      args: {},
      ...(entry.status === 'failed' ? { error: hint } : {})
    }
  })
}
