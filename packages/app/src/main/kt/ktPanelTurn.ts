import { randomUUID } from 'node:crypto'
import { buildAgentRoute, normalizeAgentRoute } from '@shared/agent'
import type { AgentThreadInteractionScope } from '@shared/api/agentThreadInteraction'
import type { ServiceInvocationContext } from '@shared/api/apiUtils/serviceInvocation'
import type { KtCanvasCall } from '@magicpot/terrarium-core'
import type { CanvasToolAdmission } from '../api/canvasAgentTools'
import type { AssistantRoute, AssistantRunToolProvider } from '../assistantRuntime/types'
import { createKtCanvasTools, type KtCanvasRuntime } from './ktCanvasTools'

/** All conversations of the panel share one thread of the project, and so one work folder. */
const PANEL_THREAD = 'kohaku-terrarium'

export const ktPanelRoute = (projectId: string): AssistantRoute =>
  normalizeAgentRoute(
    buildAgentRoute({
      channel: 'canvas',
      scopeType: 'thread',
      scopeId: projectId,
      threadId: PANEL_THREAD
    })
  ) as AssistantRoute

const asError = (value: unknown): Error =>
  value instanceof Error ? value : new Error('The project was closed.')

/** The canvas side of one turn that KohakuTerrarium runs for its own panel. */
export function startKtPanelTurn(options: {
  projectId: string
  /** KohakuTerrarium's id of the conversation. */
  conversationId: string
  /** The window of the latest message from the panel. */
  invocation: ServiceInvocationContext
  /** Ends the turn in KohakuTerrarium. Called at most once, and never after `finish`. */
  stop(reason: Error): void
  prepareCanvas(
    scope: AgentThreadInteractionScope,
    invocation: ServiceInvocationContext
  ): {
    signal: AbortSignal
    admission: CanvasToolAdmission
    toolProvider: AssistantRunToolProvider
    dispose(): void
  }
  getRuntime(): KtCanvasRuntime
  /** The lock of this conversation, which outlives the turn. */
  lock?: { held(): boolean; failed(reason: Error): void }
  language?: string
}): {
  callTool: KtCanvasCall
  toolStarted(jobId: string): void
  finish(): void
  acting(): boolean
  cutOffSaid(callSignal: AbortSignal): string | undefined
} {
  const route = ktPanelRoute(options.projectId)
  const canvas = options.prepareCanvas(
    { route, conversationId: options.conversationId },
    options.invocation
  )
  if (canvas.signal.aborted) {
    canvas.dispose()
    throw asError(canvas.signal.reason)
  }
  const ending = new AbortController()
  let finished = false

  const end = (error: Error): void => {
    if (ending.signal.aborted) return
    ending.abort(error)
    options.stop(error)
  }
  const onProjectGone = (): void =>
    end(Object.assign(asError(canvas.signal.reason), { ktFailure: 'project-closed' }))
  canvas.signal.addEventListener('abort', onProjectGone, { once: true })

  const tools = createKtCanvasTools({
    admission: canvas.admission,
    toolProvider: canvas.toolProvider,
    route,
    runId: `run-${randomUUID()}`,
    turnSignal: AbortSignal.any([canvas.signal, ending.signal]),
    getRuntime: options.getRuntime,
    endTurn: (_name, _args, error) => end(error),
    endAtLimit: end,
    ...(options.lock === undefined ? {} : { lock: { ...options.lock, language: options.language } })
  })

  return {
    callTool: tools.callTool,
    toolStarted: tools.toolStarted,
    acting: tools.acting,
    cutOffSaid: tools.cutOffSaid,
    finish: () => {
      if (finished) return
      finished = true
      canvas.signal.removeEventListener('abort', onProjectGone)
      ending.abort(new Error('The turn has ended.'))
      canvas.dispose()
    }
  }
}
