import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { ChatAttachment, LLMChatReq, LLMChatResp } from '@shared/api/svcLLMProxy'
import type { LLMAPIProfile } from '@shared/config/config'
import type { LLMDeltaEvent, ToolHistoryEntry } from '@shared/llm/types'
import type { CanvasToolAdmission } from '../api/canvasAgentTools'
import { AssistantToolResultError } from '../assistantRuntime/toolFailure'
import type { AssistantRoute, AssistantRunToolProvider } from '../assistantRuntime/types'
import type { KtAgent } from '@magicpot/terrarium-core'
import { createKtCanvasTools, type KtCanvasRuntime } from './ktCanvasTools'
import { runKtChat } from './ktChat'

export { KT_VIEW_ONLY_CANVAS_TOOLS } from './ktCanvasTools'

export type KtCanvasChatOptions = {
  /** Attachments may still be chunked. Never changed here. */
  req: LLMChatReq
  /** From the renderer, not trusted. */
  userKeys: unknown
  /** Already chosen by the caller. */
  profile: LLMAPIProfile
  route: AssistantRoute
  canvas: {
    admission: CanvasToolAdmission
    toolProvider: AssistantRunToolProvider
    imageAttachments?: () => ChatAttachment[]
  }
  signal: AbortSignal
  onDelta(event: LLMDeltaEvent): void
  deps: {
    materializeAttachments(req: LLMChatReq): Promise<LLMChatReq>
    resolveWorkDir(route: AssistantRoute): Promise<string>
    getRuntime(): KtCanvasRuntime
    getAgent(): Promise<Pick<KtAgent, 'runTurn'>>
    requestApproval(input: {
      toolName: string
      args: Record<string, unknown>
      route: AssistantRoute
      signal: AbortSignal
    }): Promise<void>
  }
}

type FailedCall = Readonly<{ name: string; args: Record<string, unknown>; error: Error }>
type TurnMetadata = { runId: string; toolHistory: ToolHistoryEntry[] }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const isTurnMetadata = (value: unknown): value is TurnMetadata =>
  isRecord(value) && typeof value.runId === 'string' && Array.isArray(value.toolHistory)

const turnMetadataOf = (value: unknown): TurnMetadata | undefined => {
  if (value === null || typeof value !== 'object' || !('metadata' in value)) return undefined
  return isTurnMetadata(value.metadata) ? value.metadata : undefined
}

const attachMetadata = (value: unknown, metadata: TurnMetadata | undefined): void => {
  if (metadata !== undefined && value instanceof Error && Object.isExtensible(value))
    Object.assign(value, { metadata })
}

/** Ending the turn marks every open tool as cancelled. The one that failed must say so. */
const markFailed = (
  history: ToolHistoryEntry[],
  failed: FailedCall
): ToolHistoryEntry | undefined => {
  const open = history.filter(
    (entry) => entry.toolName === failed.name && entry.status !== 'completed'
  )
  const entry =
    open.find((item) => isDeepStrictEqual(item.args, failed.args)) ??
    (open.length === 1 ? open[0] : undefined)
  if (entry === undefined) return undefined
  entry.status = 'failed'
  entry.error = failed.error.message
  if (failed.error instanceof AssistantToolResultError) {
    entry.content = failed.error.toolResult.content
    if (failed.error.toolResult.metadata)
      entry.metadata = { ...entry.metadata, ...failed.error.toolResult.metadata }
  }
  return entry
}

/** One Agent-panel request through KohakuTerrarium, with MagicPot's own canvas tools. */
export async function runKtCanvasChat(options: KtCanvasChatOptions): Promise<LLMChatResp> {
  const { canvas, deps, route, signal } = options
  signal.throwIfAborted()
  const req = await deps.materializeAttachments(options.req)
  signal.throwIfAborted()
  const workDir = await deps.resolveWorkDir(route)
  signal.throwIfAborted()
  const agent = await deps.getAgent()
  signal.throwIfAborted()

  const runId = `run-${randomUUID()}`
  const ending = new AbortController()
  const turnSignal = AbortSignal.any([signal, ending.signal])
  let failed: FailedCall | undefined

  /** The first failure decides. Once the user has stopped, there is nothing left to end. */
  const endTurn = (name: string, args: Record<string, unknown>, error: Error): void => {
    if (turnSignal.aborted) return
    failed = { name, args, error }
    ending.abort(error)
  }

  const tools = createKtCanvasTools({
    admission: canvas.admission,
    toolProvider: canvas.toolProvider,
    route,
    runId,
    turnSignal,
    getRuntime: () => deps.getRuntime(),
    endTurn,
    endAtLimit: (error) => ending.abort(error)
  })

  const onDelta = (event: LLMDeltaEvent): void => {
    options.onDelta(event)
    if (event.type === 'tool-status' && event.toolStatus !== undefined)
      tools.toolStarted(event.toolStatus.toolCallId)
  }

  /** What the turn ends with after a failed tool: the user's stop first, then the tool's error. */
  const endedBy = (call: FailedCall, metadata: TurnMetadata | undefined): unknown => {
    if (signal.aborted) {
      attachMetadata(signal.reason, metadata)
      return signal.reason
    }
    const entry = metadata === undefined ? undefined : markFailed(metadata.toolHistory, call)
    if (metadata !== undefined && entry !== undefined) {
      try {
        options.onDelta({
          type: 'tool-status',
          delta: '',
          toolStatus: {
            runId: entry.runId,
            toolCallId: entry.toolCallId,
            toolName: entry.toolName,
            status: 'failed'
          },
          metadata: { runId, toolHistory: structuredClone(metadata.toolHistory) }
        })
      } catch {
        // Showing the failure must not replace it.
      }
    }
    attachMetadata(call.error, metadata)
    return call.error
  }

  let response: LLMChatResp
  try {
    response = await runKtChat({
      req,
      userKeys: options.userKeys,
      profile: options.profile,
      workDir,
      agent,
      callTool: tools.callTool,
      approve: (input) => deps.requestApproval({ ...input, route }),
      signal: turnSignal,
      onDelta,
      runId
    })
  } catch (error) {
    // Something else may fail while a turn is being ended, such as saving. It is not the reason.
    const metadata = turnMetadataOf(error)
    if (failed !== undefined) throw endedBy(failed, metadata)
    if (signal.aborted) {
      attachMetadata(signal.reason, metadata)
      throw signal.reason
    }
    const overLimit = tools.overLimit()
    if (overLimit !== undefined && ending.signal.aborted) {
      attachMetadata(overLimit, metadata)
      throw overLimit
    }
    throw error
  }
  // KohakuTerrarium may finish in the same moment. The failure still decides.
  if (failed !== undefined) throw endedBy(failed, turnMetadataOf(response))
  const images = canvas.imageAttachments?.() ?? []
  return images.length > 0
    ? { ...response, attachments: [...(response.attachments ?? []), ...images] }
    : response
}
