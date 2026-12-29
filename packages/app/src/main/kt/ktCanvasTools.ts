import { randomUUID } from 'node:crypto'
import { MAX_AGENT_TOOL_CALLS } from '@shared/llm/nativeTools'
import type { KtCanvasCall } from '@magicpot/terrarium-core'
import type { CanvasToolAdmission } from '../api/canvasAgentTools'
import { CANVAS_CREATIVE_TOOL_NAMES } from '../api/canvasCreativeTools'
import { requiresCreativeMutationAuthorization } from '../magicAgentRuntime/tools/helpers'
import { createMagicAgentCreativeToolRegistry } from '../magicAgentRuntime/tools/registry'
import type { AssistantRoute, AssistantRunToolProvider } from '../assistantRuntime/types'
import {
  ktCanvasCancelledText,
  ktCanvasCutOffText,
  ktCanvasFailure,
  ktCanvasLockedText,
  ktCanvasReason,
  type KtCanvasFailure
} from './ktCanvasFailure'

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

/**
 * The canvas tools that KohakuTerrarium is told only read, so that it asks nothing of its own
 * before them: those that only look and that MagicPot itself runs without asking the user. Both
 * must hold. A tool without permission fields counts as one that reads, so a new one is asked
 * about until it is also named in the list above.
 */
export function ktCanvasToolsThatOnlyRead(): ReadonlySet<string> {
  const unasked = new Set(
    createMagicAgentCreativeToolRegistry()
      .listTools({})
      .filter((tool) => !requiresCreativeMutationAuthorization(tool))
      .map((tool) => tool.name)
  )
  return new Set(KT_VIEW_ONLY_CANVAS_TOOLS.filter((name) => unasked.has(name)))
}

/** The canvas tools that MagicPot asks the user about before they run. */
const toolsThatAsk = (): ReadonlySet<string> =>
  new Set(
    createMagicAgentCreativeToolRegistry()
      .listTools({})
      .filter((tool) => requiresCreativeMutationAuthorization(tool))
      .map((tool) => tool.name)
  )

const canvasTools = new Set<string>(CANVAS_CREATIVE_TOOL_NAMES)
const viewOnlyTools = new Set<string>(KT_VIEW_ONLY_CANVAS_TOOLS)

export type KtCanvasRuntime = {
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

const asError = (value: unknown): Error => {
  if (value instanceof Error) return value
  try {
    return new Error(String(value))
  } catch {
    return new Error('The tool failed.')
  }
}

/** The canvas server marks the signal of a call that the user cancelled on its own. */
const cancelled = (signal: AbortSignal): boolean =>
  (signal.reason as { ktCancelled?: unknown } | undefined)?.ktCancelled === true

export type KtCanvasTools = {
  callTool: KtCanvasCall
  /** Every tool of the turn counts, also those that never reach the canvas. */
  toolStarted(id: string): void
  overLimit(): Error | undefined
  /** True while a call that acts has begun and not returned. */
  acting(): boolean
  /** What the call with this signal is told that the end of the turn cuts off. */
  cutOffSaid(callSignal: AbortSignal): string | undefined
}

/** The canvas calls of one turn: what may run, one after another, and what ends the turn. */
export function createKtCanvasTools(options: {
  admission: CanvasToolAdmission
  toolProvider: AssistantRunToolProvider
  route: AssistantRoute
  runId: string
  turnSignal: AbortSignal
  getRuntime(): KtCanvasRuntime
  /** A tool that acts has failed. */
  endTurn(name: string, args: Record<string, unknown>, error: Error): void
  /**
   * In the Agent panel a failure does not end the turn by itself: it locks what acts, until the
   * user writes again. Without it, `endTurn` is what a failure does.
   */
  lock?: {
    held(): boolean
    failed(failure: KtCanvasFailure): void
    language?: string
  }
  /** Called once, when no tool is acting any more. */
  endAtLimit(error: Error): void
}): KtCanvasTools {
  const { route, runId, turnSignal, endTurn, lock } = options

  /**
   * Tools that act run one at a time: the failure of one must not cut off another that may already
   * have been submitted. Undefined while none runs.
   */
  let acting: Promise<void> | undefined

  const startedTools = new Set<string>()
  let overLimit: Error | undefined
  const asksFirst = toolsThatAsk()
  /** The calls that act and have begun: one that waits for the user to confirm has not. */
  let begunActing = 0
  /** Of each call that has not returned, by its signal: whether it acts and has begun. */
  const calls = new WeakMap<AbortSignal, { acts: boolean; begun: boolean }>()

  /** KohakuTerrarium has no limit of its own, so a model that keeps calling tools never ends. */
  const toolStarted = (id: string): void => {
    if (overLimit !== undefined) return
    startedTools.add(id)
    if (startedTools.size <= MAX_AGENT_TOOL_CALLS) return
    const error = Object.assign(
      new Error(
        `Stopped after ${MAX_AGENT_TOOL_CALLS} tool calls in one turn. Send another message to continue.`
      ),
      { ktFailure: 'tool-limit' }
    )
    overLimit = error
    // The tool that is acting now finishes first. No other one starts.
    if (acting === undefined) options.endAtLimit(error)
    else void acting.then(() => options.endAtLimit(error))
  }

  const callTool: KtCanvasCall = async (name, args, callSignal) => {
    if (!canvasTools.has(name))
      throw new Error('This tool is not available to KohakuTerrarium in the Agent panel.')
    const toolSignal = AbortSignal.any([callSignal, turnSignal])
    const acts = !viewOnlyTools.has(name)
    // Also while it waits for the one before: that one has not begun.
    calls.set(callSignal, { acts, begun: false })
    if (!acts) return runTool(name, args, callSignal, toolSignal)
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
    // Looked at when the call's turn has come: the one before it may have failed meanwhile.
    if (acts && lock?.held()) throw new Error(ktCanvasLockedText(lock.language))
    const givenArgs = structuredClone(args)
    // Nobody hears the result of a call that was cut off, yet it may have been submitted. The turn
    // ends at once, or the model could submit it a second time.
    let invoked = false
    let told: KtCanvasFailure | undefined
    const failed = (error: Error): Error => {
      if (lock === undefined) {
        endTurn(name, givenArgs, error)
        return error
      }
      if (told === undefined) {
        told = ktCanvasFailure(error, invoked, lock.language)
        lock.failed(told)
      }
      return told
    }
    const onCutOff = (): void => {
      // The user cancelled it: nothing has failed.
      if (cancelled(callSignal)) return
      // Without a lock the old words stay.
      if (lock !== undefined && !invoked) {
        const never = new Error(`"${name}" was cut off before it was run. Nothing was submitted.`)
        failed(Object.assign(never, { notSubmitted: true }))
        return
      }
      failed(
        new Error(
          `"${name}" was cut off before its result arrived. It may already have been submitted, so check before running it again.`
        )
      )
    }
    const begin = (): void => {
      if (invoked) return
      invoked = true
      if (!acts) return
      begunActing += 1
      calls.set(callSignal, { acts, begun: true })
    }
    if (acts) callSignal.addEventListener('abort', onCutOff, { once: true })
    // What the operation itself returns: the runtime lets go as soon as the signal aborts. Only
    // calls that act queue, so only theirs is kept.
    let operation: Promise<unknown> | undefined
    const watched: AssistantRunToolProvider = {
      listTools: () => options.toolProvider.listTools(),
      callTool: (...given) => {
        const running = options.toolProvider.callTool(...given)
        operation = running
        return running
      }
    }
    try {
      const result = await options.admission.run(
        name,
        toolSignal,
        () => {
          // Without a lock nothing tells the two apart, as before.
          if (lock === undefined || !asksFirst.has(name)) begin()
          return options.getRuntime().callTool(route, name, args, {
            allowedToolNames: [name],
            toolProvider: acts ? watched : options.toolProvider,
            signal: toolSignal,
            runId,
            toolCallId: `kt-${randomUUID()}`
          })
        },
        begin
      )
      return result.content
    } catch (error) {
      // Nobody hears this, and the user's own cancel locks nothing.
      if (cancelled(callSignal)) throw error
      // Before KohakuTerrarium hears of it, so the model cannot try again.
      // The panel keeps folders and keys of this machine out of every reason.
      if (!acts)
        throw lock === undefined ? error : new Error(ktCanvasReason(asError(error).message))
      const said = failed(asError(error))
      // Without a lock, what was thrown is passed on as it is.
      throw lock === undefined ? error : said
    } finally {
      callSignal.removeEventListener('abort', onCutOff)
      // A cancelled operation may go on. The next one waits until it has really returned.
      if (cancelled(callSignal)) await operation?.then(undefined, () => undefined)
      if (acts && invoked) begunActing -= 1
    }
  }

  return {
    callTool,
    toolStarted,
    overLimit: () => overLimit,
    acting: () => begunActing > 0,
    cutOffSaid: (callSignal) => {
      const call = calls.get(callSignal)
      if (lock === undefined || call === undefined) return undefined
      if (cancelled(callSignal)) return ktCanvasCancelledText(call.acts, call.begun, lock.language)
      return ktCanvasCutOffText(call.acts, call.begun, lock.language)
    }
  }
}
