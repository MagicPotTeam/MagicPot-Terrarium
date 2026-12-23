import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { ChatAttachment, LLMChatReq, LLMChatResp } from '@shared/api/svcLLMProxy'
import type { LLMAPIProfile } from '@shared/config/config'
import { MAX_AGENT_TOOL_CALLS } from '@shared/llm/nativeTools'
import type { LLMDeltaEvent, ToolHistoryEntry } from '@shared/llm/types'
import type { CanvasToolAdmission } from '../api/canvasAgentTools'
import { CANVAS_CREATIVE_TOOL_NAMES } from '../api/canvasCreativeTools'
import { AssistantToolResultError } from '../assistantRuntime/toolFailure'
import type { AssistantRoute, AssistantRunToolProvider } from '../assistantRuntime/types'
import type { KtAgent } from './ktAgent'
import type { KtCanvasCall } from './ktCanvasServer'
import { runKtChat } from './ktChat'

/**
 * Only these hand a failure back to the model. Anything else may already have been charged or
 * submitted, so its failure ends the turn. A tool added later is therefore safe by default.
 */
export const KT_VIEW_ONLY_CANVAS_TOOLS: readonly string[] = [
  'comfyui.status',
  'comfyui.queue',
  'qapp.list',
  'qapp.get',
  'canvas.status',
  'image.inspect',
  'video.inspect',
  'model.list',
  'model.inspect',
  'model.status',
  'asset.list'
]

const canvasTools = new Set<string>(CANVAS_CREATIVE_TOOL_NAMES)
const viewOnlyTools = new Set<string>(KT_VIEW_ONLY_CANVAS_TOOLS)

type CanvasRuntime = {
  callTool(
    route: AssistantRoute,
    name: string,
    args: Record<string, unknown>,
    options: {
      allowedToolNames: string[]
      toolProvider: AssistantRunToolProvider
      signal: AbortSignal
      runId: string
      toolCallId: string
    }
  ): Promise<{ content: string }>
}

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
    getRuntime(): CanvasRuntime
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

const asError = (value: unknown): Error => {
  if (value instanceof Error) return value
  try {
    return new Error(String(value))
  } catch {
    return new Error('The tool failed.')
  }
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

  /**
   * Tools that act run one at a time: the failure of one must not cut off another that may already
   * have been submitted. Undefined while none runs.
   */
  let acting: Promise<void> | undefined

  const startedTools = new Set<string>()
  let overLimit: Error | undefined

  /** KohakuTerrarium has no limit of its own, so a model that keeps calling tools never ends. */
  const onDelta = (event: LLMDeltaEvent): void => {
    options.onDelta(event)
    if (event.type !== 'tool-status' || overLimit !== undefined) return
    if (event.toolStatus !== undefined) startedTools.add(event.toolStatus.toolCallId)
    if (startedTools.size <= MAX_AGENT_TOOL_CALLS) return
    const error = new Error(
      `Stopped after ${MAX_AGENT_TOOL_CALLS} tool calls in one turn. Send another message to continue.`
    )
    overLimit = error
    // The tool that is acting now finishes first. No other one starts.
    if (acting === undefined) ending.abort(error)
    else void acting.then(() => ending.abort(error))
  }

  const callTool: KtCanvasCall = async (name, args, callSignal) => {
    if (!canvasTools.has(name))
      throw new Error('This tool is not available to KohakuTerrarium in the Agent panel.')
    const toolSignal = AbortSignal.any([callSignal, turnSignal])
    if (viewOnlyTools.has(name)) return runTool(name, args, callSignal, toolSignal)
    const start = (): Promise<string> => runTool(name, args, callSignal, toolSignal)
    const run = acting === undefined ? start() : acting.then(start)
    const settled: Promise<void> = run.then(
      () => undefined,
      () => undefined
    )
    acting = settled
    void settled.then(() => {
      if (acting === settled) acting = undefined
    })
    return run
  }

  const runTool = async (
    name: string,
    args: Record<string, unknown>,
    callSignal: AbortSignal,
    toolSignal: AbortSignal
  ): Promise<string> => {
    toolSignal.throwIfAborted()
    if (overLimit !== undefined) throw overLimit
    const acts = !viewOnlyTools.has(name)
    const givenArgs = structuredClone(args)
    // Nobody hears the result of a call that was cut off, yet it may have been submitted. The turn
    // ends at once, or the model could submit it a second time.
    const onCutOff = (): void =>
      endTurn(
        name,
        givenArgs,
        new Error(
          `"${name}" was cut off before its result arrived. It may already have been submitted, so check before running it again.`
        )
      )
    if (acts) callSignal.addEventListener('abort', onCutOff, { once: true })
    try {
      const result = await canvas.admission.run(name, toolSignal, () =>
        deps.getRuntime().callTool(route, name, args, {
          allowedToolNames: [name],
          toolProvider: canvas.toolProvider,
          signal: toolSignal,
          runId,
          toolCallId: `kt-${randomUUID()}`
        })
      )
      return result.content
    } catch (error) {
      // Before KohakuTerrarium hears of it, so the model cannot try again.
      if (acts) endTurn(name, givenArgs, asError(error))
      throw error
    } finally {
      callSignal.removeEventListener('abort', onCutOff)
    }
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
      callTool,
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
