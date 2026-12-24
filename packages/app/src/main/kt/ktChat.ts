import { randomUUID } from 'node:crypto'
import type { LLMChatReq, LLMChatResp } from '@shared/api/svcLLMProxy'
import type { LLMAPIProfile } from '@shared/config/config'
import type { LLMDeltaEvent, ToolHistoryEntry } from '@shared/llm/types'
import type { KtAgent } from './ktAgent'
import type { KtCanvasCall } from './ktCanvasServer'
import { KtTurnEvents } from './ktTurnEvents'
import type { KtConfirmRequest } from './ktClient'
import { parseKtUserKeys, prepareKtChatRequest } from './ktChatRequest'

type KtChatMetadata = Readonly<{
  runId: string
  toolHistory: ToolHistoryEntry[]
}>

type ParsedConfirmation = Readonly<{
  toolName: string
  args: Record<string, unknown>
}>

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const parseConfirmation = (request: KtConfirmRequest): ParsedConfirmation | null => {
  const match = /^Allow (.+)\?$/.exec(request.prompt)
  if (match === null) return null
  const toolName = match[1]
  if (toolName === undefined || toolName.trim().length === 0) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(request.detail)
  } catch {
    return null
  }
  if (!isRecord(parsed)) return null
  return { toolName, args: parsed }
}

const withMetadata = (value: unknown, metadata: KtChatMetadata): unknown => {
  if (value instanceof Error && Object.isExtensible(value)) {
    Object.assign(value, { metadata })
  }
  return value
}

export function runKtChat(options: {
  req: LLMChatReq
  userKeys: unknown
  profile: LLMAPIProfile
  workDir: string
  agent: Pick<KtAgent, 'runTurn'>
  callTool: KtCanvasCall
  approve(input: {
    toolName: string
    args: Record<string, unknown>
    signal: AbortSignal
  }): Promise<void>
  signal: AbortSignal
  onDelta(event: LLMDeltaEvent): void
  /** The caller's own run id, when it records tool calls under one. */
  runId?: string
}): Promise<LLMChatResp> {
  if (options.signal.aborted) {
    return Promise.reject(options.signal.reason)
  }

  try {
    const userKeys = parseKtUserKeys(options.userKeys)
    const conversationId = options.req.conversationId
    if (typeof conversationId !== 'string' || conversationId.length === 0) {
      throw new Error('A conversation id is required for KohakuTerrarium.')
    }

    const runId = options.runId ?? `run-${randomUUID()}`
    let content = ''
    let allowDelta = true
    const events = new KtTurnEvents({
      runId,
      signal: options.signal,
      onText: (delta) => {
        if (!options.signal.aborted) content += delta
        if (!allowDelta || options.signal.aborted) return
        options.onDelta({ type: 'text-delta', delta })
      },
      onTool: (status, history) => {
        if (!allowDelta || options.signal.aborted) return
        options.onDelta({
          type: 'tool-status',
          delta: '',
          toolStatus: status,
          metadata: { runId, toolHistory: structuredClone(history) }
        })
      }
    })

    const turn = {
      conversationId,
      workDir: options.workDir,
      userKeys,
      prepare(missed: number) {
        return prepareKtChatRequest({ req: options.req, profile: options.profile, missed })
      },
      signal: options.signal,
      callTool: options.callTool,
      confirm: async (request: KtConfirmRequest, signal: AbortSignal): Promise<boolean> => {
        const parsed = parseConfirmation(request)
        if (parsed === null) return false
        try {
          await options.approve({ toolName: parsed.toolName, args: parsed.args, signal })
          return true
        } catch {
          return false
        }
      },
      onEvent: (event: Parameters<KtTurnEvents['handle']>[0]) => {
        events.handle(event)
      }
    }

    return (async (): Promise<LLMChatResp> => {
      let outcome: 'completed' | 'cancelled'
      try {
        outcome = await options.agent.runTurn(turn)
      } catch (error) {
        events.finish('failed')
        throw withMetadata(error, { runId, toolHistory: events.toolHistory() })
      }

      if (outcome === 'completed') {
        events.finish('completed')
        const toolHistory = events.toolHistory()
        if (content.trim().length === 0 && toolHistory.length === 0) {
          throw withMetadata(new Error('KohakuTerrarium ended the turn without a reply.'), {
            runId,
            toolHistory
          })
        }
        return {
          content,
          finishReason: 'stop',
          ...(toolHistory.length > 0 ? { metadata: { runId, toolHistory } } : {})
        }
      }

      allowDelta = false
      events.finish('cancelled')
      const toolHistory = events.toolHistory()
      if (options.signal.aborted) {
        throw withMetadata(options.signal.reason, { runId, toolHistory })
      }
      throw withMetadata(new Error('KohakuTerrarium was stopped.'), { runId, toolHistory })
    })()
  } catch (error) {
    return Promise.reject(error)
  }
}
