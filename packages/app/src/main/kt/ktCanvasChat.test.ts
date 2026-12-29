import { describe, expect, it } from 'vitest'
import type { ChatAttachment, LLMChatReq } from '@shared/api/svcLLMProxy'
import type { LLMDeltaEvent } from '@shared/llm/types'
import { CANVAS_CREATIVE_TOOL_NAMES } from '../api/canvasCreativeTools'
import { requiresCreativeMutationAuthorization } from '../magicAgentRuntime/tools/helpers'
import { createMagicAgentCreativeToolRegistry } from '../magicAgentRuntime/tools/registry'
import { ktCanvasToolsThatOnlyRead } from './ktCanvasTools'
import { AssistantToolResultError } from '../assistantRuntime/toolFailure'
import type { AssistantRoute, AssistantRunToolProvider } from '../assistantRuntime/types'
import type { KtAgent } from '@magicpot/terrarium-core'
import {
  KT_VIEW_ONLY_CANVAS_TOOLS,
  runKtCanvasChat,
  type KtCanvasChatOptions
} from './ktCanvasChat'

type AgentTurn = Parameters<KtAgent['runTurn']>[0]
type Runtime = ReturnType<KtCanvasChatOptions['deps']['getRuntime']>
type RuntimeCall = Parameters<Runtime['callTool']>
type Approval = Parameters<KtCanvasChatOptions['deps']['requestApproval']>[0]

const route: AssistantRoute = {
  channel: 'canvas',
  scopeType: 'thread',
  scopeId: 'project-1',
  threadId: 'pane-1'
}
const toolProvider: AssistantRunToolProvider = {
  listTools: () => [],
  callTool: async () => {
    throw new Error('the provider must not be called directly')
  }
}
const request = (): LLMChatReq => ({
  conversationId: 'conv-1',
  messages: [{ role: 'user', content: 'hello' }]
})

type Setup = {
  turn?: (turn: AgentTurn) => Promise<'completed' | 'cancelled'>
  tool?: (...call: RuntimeCall) => Promise<{ content: string }>
  approve?: (input: Approval) => Promise<void>
  images?: ChatAttachment[]
  abort?: AbortController
  req?: LLMChatReq
  materialize?: (req: LLMChatReq) => Promise<LLMChatReq>
  onStep?: (step: string) => void
  onDelta?: (event: LLMDeltaEvent) => void
}

const setup = (o: Setup = {}) => {
  const steps: string[] = []
  const admitted: string[] = []
  const calls: { call: RuntimeCall; insideAdmission: boolean }[] = []
  const deltas: LLMDeltaEvent[] = []
  const workDirs: string[] = []
  const abort = o.abort ?? new AbortController()
  let inside = false
  const options: KtCanvasChatOptions = {
    req: o.req ?? request(),
    userKeys: ['key-1'],
    profile: {
      id: 'profile-1',
      model_name: 'some-model',
      base_url: 'https://proxy.example/v1/chat/completions',
      api_key: 'sk-test'
    },
    route,
    canvas: {
      admission: {
        run: async (name, signal, operation) => {
          signal?.throwIfAborted()
          admitted.push(name)
          inside = true
          try {
            return await operation()
          } finally {
            inside = false
          }
        }
      },
      toolProvider,
      ...(o.images === undefined ? {} : { imageAttachments: () => o.images ?? [] })
    },
    signal: abort.signal,
    onDelta: (event) => {
      deltas.push(event)
      o.onDelta?.(event)
    },
    deps: {
      materializeAttachments: async (req) => {
        steps.push('attachments')
        return o.materialize ? await o.materialize(req) : req
      },
      resolveWorkDir: async () => {
        steps.push('work dir')
        o.onStep?.('work dir')
        return '/work/dir'
      },
      getRuntime: () => ({
        callTool: async (...call) => {
          calls.push({ call, insideAdmission: inside })
          return o.tool ? await o.tool(...call) : { content: 'tool result' }
        }
      }),
      getAgent: async () => {
        steps.push('agent')
        o.onStep?.('agent')
        return {
          runTurn: async (turn) => {
            steps.push('turn')
            workDirs.push(turn.workDir)
            if (o.turn) return await o.turn(turn)
            turn.onEvent({ type: 'text', text: 'hi' })
            return 'completed'
          }
        }
      },
      requestApproval: async (input) => {
        await o.approve?.(input)
      }
    }
  }
  return { options, steps, admitted, calls, deltas, workDirs, abort }
}

const reportStart = (
  turn: AgentTurn,
  jobId: string,
  name: string,
  args: Record<string, unknown> = {}
): void =>
  turn.onEvent({
    type: 'tool-start',
    jobId,
    name: 'mcp_call',
    args: { server: 'magicpot', tool: name, args }
  })

/** One canvas call the way KohakuTerrarium reports it. Gives back what the model would see. */
const runTool = async (
  turn: AgentTurn,
  jobId: string,
  name: string,
  args: Record<string, unknown> = {},
  signal: AbortSignal = new AbortController().signal
): Promise<string> => {
  reportStart(turn, jobId, name, args)
  const output = await turn
    .callTool(name, args, signal)
    .catch(
      (error: unknown) => `[MCP Error] ${error instanceof Error ? error.message : String(error)}`
    )
  turn.onEvent({ type: 'tool-done', jobId, name: 'mcp_call', output })
  return output
}

const rejectionOf = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('promise unexpectedly resolved')
}

const historyOf = (value: unknown): Record<string, unknown>[] => {
  if (value === null || typeof value !== 'object' || !('metadata' in value))
    throw new Error('missing metadata')
  const { metadata } = value
  if (metadata === null || typeof metadata !== 'object' || !('toolHistory' in metadata))
    throw new Error('missing history')
  if (!Array.isArray(metadata.toolHistory)) throw new Error('history is not a list')
  return metadata.toolHistory
}

const statuses = (deltas: LLMDeltaEvent[]): string[] =>
  deltas.flatMap((event) =>
    event.type === 'tool-status' && event.toolStatus
      ? [`${event.toolStatus.toolName}:${event.toolStatus.status}`]
      : []
  )

const mutating = ['comfyui.workflow.submit', 'canvas.export', 'image.create', 'video.create']

describe('runKtCanvasChat', () => {
  // KohakuTerrarium asks nothing about a call of the canvas, so MagicPot's own asking is all there
  // is. A tool that is added must be put into one of the two lists, with its asking checked below.
  it('splits all canvas tools into eleven that only look and five that act', () => {
    expect(KT_VIEW_ONLY_CANVAS_TOOLS).toHaveLength(11)
    expect([...KT_VIEW_ONLY_CANVAS_TOOLS, ...mutating, 'asset.import'].sort()).toEqual(
      [...CANVAS_CREATIVE_TOOL_NAMES].sort()
    )
  })

  it('tells KohakuTerrarium that only reads what only looks and asks nothing here', () => {
    const marked = ktCanvasToolsThatOnlyRead()
    const definitions = createMagicAgentCreativeToolRegistry().listTools({})
    const asks = (name: string): boolean => {
      const definition = definitions.find((tool) => tool.name === name)
      if (definition === undefined) throw new Error(`no tool ${name}`)
      return requiresCreativeMutationAuthorization(definition)
    }
    for (const name of [...mutating, 'asset.import']) {
      expect([name, asks(name), marked.has(name)]).toEqual([name, true, false])
    }
    expect([...marked].sort()).toEqual([...KT_VIEW_ONLY_CANVAS_TOOLS].sort())
    expect(marked).toHaveProperty('size', 11)
    // One that asks nothing but that nobody listed: as a tool that is added later.
    expect([asks('project.trace.list'), marked.has('project.trace.list')]).toEqual([false, false])
  })

  it('restores attachments, finds the work dir and only then starts a turn', async () => {
    const image = 'data:image/png;base64,QUJD'
    const req = request()
    const before = structuredClone(req)
    let sent: unknown
    const t = setup({
      req,
      materialize: async (value) => ({
        ...value,
        messages: [{ role: 'user', content: 'hello', attachments: [{ type: 'image', url: image }] }]
      }),
      turn: async (turn) => {
        sent = turn.prepare(0).content
        turn.onEvent({ type: 'text', text: 'hi' })
        return 'completed'
      }
    })
    const response = await runKtCanvasChat(t.options)
    expect(response).toEqual({ content: 'hi', finishReason: 'stop' })
    expect(t.steps).toEqual(['attachments', 'work dir', 'agent', 'turn'])
    expect(t.workDirs).toEqual(['/work/dir'])
    expect(sent).toEqual([
      { type: 'text', text: 'hello' },
      { type: 'image_url', image_url: { url: image } }
    ])
    expect(req).toEqual(before)
  })

  it('does nothing when already stopped, and stops between the steps', async () => {
    const reason = new Error('stop')
    const early = new AbortController()
    early.abort(reason)
    const first = setup({ abort: early })
    expect(await rejectionOf(runKtCanvasChat(first.options))).toBe(reason)
    expect(first.steps).toEqual([])

    const abort = new AbortController()
    const second = setup({
      abort,
      materialize: async (req) => {
        abort.abort(reason)
        return req
      }
    })
    expect(await rejectionOf(runKtCanvasChat(second.options))).toBe(reason)
    expect(second.steps).toEqual(['attachments'])
  })

  it('runs a canvas tool through admission and the runtime, under one run id', async () => {
    const seen: string[] = []
    const t = setup({
      turn: async (turn) => {
        seen.push(await runTool(turn, 'job-1', 'canvas.status', { a: 1 }))
        seen.push(await runTool(turn, 'job-2', 'image.create', { prompt: 'cat' }))
        return 'completed'
      }
    })
    const response = await runKtCanvasChat(t.options)
    expect(seen).toEqual(['tool result', 'tool result'])
    expect(t.admitted).toEqual(['canvas.status', 'image.create'])
    expect(t.calls.map((item) => item.insideAdmission)).toEqual([true, true])
    const [callRoute, name, args, options] = t.calls[0].call
    expect([callRoute, name, args]).toEqual([route, 'canvas.status', { a: 1 }])
    expect(options.allowedToolNames).toEqual(['canvas.status'])
    expect(options.toolProvider).toBe(toolProvider)
    expect(options.runId).toBe(response.metadata?.runId)
    expect(new Set(t.calls.map((item) => item.call[3].toolCallId)).size).toBe(2)
  })

  it('refuses a tool outside the canvas list without running it', async () => {
    let seen = ''
    const t = setup({
      turn: async (turn) => {
        seen = await runTool(turn, 'job-1', 'shell.execute', { command: 'dir' })
        return 'completed'
      }
    })
    await runKtCanvasChat(t.options)
    expect(seen).toContain('not available to KohakuTerrarium')
    expect(t.admitted).toEqual([])
    expect(t.calls).toEqual([])
  })

  it.each([...KT_VIEW_ONLY_CANVAS_TOOLS])(
    'hands a failure of %s back to the model',
    async (name) => {
      let seen = ''
      const t = setup({
        tool: async () => {
          throw new Error('bad id')
        },
        turn: async (turn) => {
          seen = await runTool(turn, 'job-1', name)
          expect(turn.signal.aborted).toBe(false)
          turn.onEvent({ type: 'text', text: 'I will try again' })
          return 'completed'
        }
      })
      const response = await runKtCanvasChat(t.options)
      expect(seen).toBe('[MCP Error] bad id')
      expect(response.content).toBe('I will try again')
      expect(historyOf(response)[0]).toMatchObject({ toolName: name, status: 'failed' })
    }
  )

  it.each([...mutating, 'asset.import'])('ends the turn when %s fails', async (name) => {
    const failure = new Error('Creative tool approval was not granted: denied')
    let again = ''
    const t = setup({
      tool: async () => {
        throw failure
      },
      turn: async (turn) => {
        await runTool(turn, 'job-1', name, { prompt: 'cat' })
        expect(turn.signal.aborted).toBe(true)
        again = await runTool(turn, 'job-2', 'canvas.status')
        return 'cancelled'
      }
    })
    const error = await rejectionOf(runKtCanvasChat(t.options))
    expect(error).toBe(failure)
    expect(again).toContain('denied')
    expect(t.calls).toHaveLength(1)
    expect(historyOf(error).map((item) => [item.toolName, item.status, item.error])).toEqual([
      [name, 'failed', failure.message],
      ['canvas.status', 'cancelled', `[MCP Error] ${failure.message}`]
    ])
    expect(statuses(t.deltas)).toEqual([`${name}:running`, `${name}:failed`])
  })

  it('marks the call that failed, not another one of the same tool', async () => {
    const failure = new AssistantToolResultError(
      { message: 'queue is full' },
      { content: 'receipt', metadata: { attempt: 1 } }
    )
    const t = setup({
      tool: async (_route, _name, args) => {
        if (args.prompt === 'dog') throw failure
        return { content: 'must not run' }
      },
      turn: async (turn) => {
        // Reported first, but its call has not arrived when the other one fails.
        reportStart(turn, 'job-1', 'image.create', { prompt: 'cat' })
        await runTool(turn, 'job-2', 'image.create', { prompt: 'dog' })
        return 'cancelled'
      }
    })
    const error = await rejectionOf(runKtCanvasChat(t.options))
    expect(error).toBe(failure)
    expect(historyOf(error)).toMatchObject([
      { toolCallId: 'job-1', status: 'cancelled' },
      {
        toolCallId: 'job-2',
        status: 'failed',
        error: 'queue is full',
        content: 'receipt',
        metadata: { attempt: 1 }
      }
    ])
  })

  it('still ends with the failure when KohakuTerrarium finishes in the same moment', async () => {
    const failure = new Error('no credit')
    const t = setup({
      tool: async () => {
        throw failure
      },
      turn: async (turn) => {
        await runTool(turn, 'job-1', 'video.create')
        return 'completed'
      }
    })
    const error = await rejectionOf(runKtCanvasChat(t.options))
    expect(error).toBe(failure)
    expect(historyOf(error)[0]).toMatchObject({ status: 'failed', error: 'no credit' })
  })

  it('lets a stop by the user win, before and after the tool failed', async () => {
    const reason = new Error('user pressed stop')
    const abort = new AbortController()
    const during = setup({
      abort,
      tool: async () => {
        abort.abort(reason)
        throw new Error('ended')
      },
      turn: async (turn) => {
        await runTool(turn, 'job-1', 'image.create')
        return 'cancelled'
      }
    })
    const first = await rejectionOf(runKtCanvasChat(during.options))
    expect(first).toBe(reason)
    expect(historyOf(first)[0]).toMatchObject({ status: 'cancelled' })
    expect(statuses(during.deltas)).toEqual(['image.create:running'])

    const laterReason = new Error('stopped a little later')
    const later = new AbortController()
    const after = setup({
      abort: later,
      tool: async () => {
        throw new Error('no credit')
      },
      turn: async (turn) => {
        await runTool(turn, 'job-1', 'image.create')
        later.abort(laterReason)
        return 'cancelled'
      }
    })
    const second = await rejectionOf(runKtCanvasChat(after.options))
    expect(second).toBe(laterReason)
    expect(historyOf(second)[0]).toMatchObject({ status: 'cancelled' })
    expect(statuses(after.deltas)).toEqual(['image.create:running'])
  })

  it('asks the user about tools of KohakuTerrarium, and a refusal does not end the turn', async () => {
    const asked: Approval[] = []
    const answers: boolean[] = []
    const confirmSignal = new AbortController().signal
    const t = setup({
      approve: async (input) => {
        asked.push(input)
        if (input.args.path === 'secret.txt') throw new Error('denied')
      },
      turn: async (turn) => {
        for (const path of ['note.txt', 'secret.txt'])
          answers.push(
            await turn.confirm(
              { id: `ask-${path}`, prompt: 'Allow read?', detail: JSON.stringify({ path }) },
              confirmSignal
            )
          )
        expect(turn.signal.aborted).toBe(false)
        turn.onEvent({ type: 'text', text: 'done' })
        return 'completed'
      }
    })
    expect((await runKtCanvasChat(t.options)).content).toBe('done')
    expect(answers).toEqual([true, false])
    expect(asked[0]).toEqual({
      toolName: 'read',
      args: { path: 'note.txt' },
      route,
      signal: confirmSignal
    })
  })

  it('adds the images made during the turn, and passes other errors through', async () => {
    const images: ChatAttachment[] = [{ type: 'image', url: 'local-media://a.png' }]
    expect((await runKtCanvasChat(setup({ images }).options)).attachments).toEqual(images)
    expect(await runKtCanvasChat(setup({ images: [] }).options)).not.toHaveProperty('attachments')

    const failure = new Error('KT connection failed.')
    const t = setup({
      turn: async () => {
        throw failure
      }
    })
    expect(await rejectionOf(runKtCanvasChat(t.options))).toBe(failure)
  })

  it.each(['work dir', 'agent'])('starts no turn when stopped during: %s', async (step) => {
    const reason = new Error('stop')
    const abort = new AbortController()
    const t = setup({
      abort,
      onStep: (name) => {
        if (name === step) abort.abort(reason)
      }
    })
    expect(await rejectionOf(runKtCanvasChat(t.options))).toBe(reason)
    expect(t.steps.at(-1)).toBe(step)
  })

  it('ends the turn at once when a call that acts loses its connection', async () => {
    const connection = new AbortController()
    let again = ''
    const t = setup({
      // The submission still goes through. Nobody is left to hear it.
      tool: async () => {
        await new Promise((resolve) => setTimeout(resolve, 20))
        return { content: 'submitted' }
      },
      turn: async (turn) => {
        const args = { prompt: 'cat' }
        const first = runTool(turn, 'job-1', 'image.create', args, connection.signal)
        connection.abort()
        expect(turn.signal.aborted).toBe(true)
        again = await runTool(turn, 'job-2', 'image.create', args)
        await first
        return 'cancelled'
      }
    })
    const error = await rejectionOf(runKtCanvasChat(t.options))
    expect(String(error)).toBe(
      'Error: "image.create" was cut off before its result arrived. It may already have been submitted, so check before running it again.'
    )
    expect(t.calls).toHaveLength(1)
    expect(again).toContain('[MCP Error]')
  })

  it('keeps the turn going when a call that only looks loses its connection', async () => {
    const connection = new AbortController()
    const t = setup({
      tool: async () => {
        throw new Error('ended')
      },
      turn: async (turn) => {
        const call = runTool(turn, 'job-1', 'canvas.status', {}, connection.signal)
        connection.abort()
        await call
        expect(turn.signal.aborted).toBe(false)
        turn.onEvent({ type: 'text', text: 'going on' })
        return 'completed'
      }
    })
    expect((await runKtCanvasChat(t.options)).content).toBe('going on')
  })

  it('does not report success while a call that acts is still open', async () => {
    const canvasTurn = new AbortController()
    const t = setup({
      tool: async (_route, _name, _args, options) =>
        await new Promise((_resolve, reject) => {
          options.signal.addEventListener('abort', () =>
            setTimeout(() => reject(new Error('journaled later')), 20)
          )
        }),
      turn: async (turn) => {
        void runTool(turn, 'job-1', 'video.create', {}, canvasTurn.signal)
        turn.onEvent({ type: 'text', text: 'all done' })
        // What KtAgent does as a turn ends.
        canvasTurn.abort()
        return 'completed'
      }
    })
    const error = await rejectionOf(runKtCanvasChat(t.options))
    expect(String(error)).toContain('"video.create" was cut off')
    expect(historyOf(error)).toMatchObject([{ toolName: 'video.create', status: 'failed' }])
  })

  it('keeps the reason when something else fails while the turn ends', async () => {
    const saving = new Error('Unable to save conversation file.')
    const failure = new Error('no credit')
    const t = setup({
      tool: async () => {
        throw failure
      },
      turn: async (turn) => {
        await runTool(turn, 'job-1', 'image.create')
        throw saving
      }
    })
    const error = await rejectionOf(runKtCanvasChat(t.options))
    expect(error).toBe(failure)
    expect(historyOf(error)[0]).toMatchObject({ status: 'failed', error: 'no credit' })
    expect(t.deltas.at(-1)?.metadata).toEqual({
      runId: t.calls[0].call[3].runId,
      toolHistory: historyOf(error)
    })

    const reason = new Error('user pressed stop')
    const abort = new AbortController()
    const stopped = setup({
      abort,
      turn: async () => {
        abort.abort(reason)
        throw saving
      }
    })
    expect(await rejectionOf(runKtCanvasChat(stopped.options))).toBe(reason)
    expect(historyOf(reason)).toEqual([])
  })

  it('keeps a frozen error when something else fails while the turn ends', async () => {
    const frozen = Object.freeze(new Error('frozen'))
    const t = setup({
      tool: async () => {
        throw frozen
      },
      turn: async (turn) => {
        await runTool(turn, 'job-1', 'image.create')
        throw new Error('Unable to save conversation file.')
      }
    })
    expect(await rejectionOf(runKtCanvasChat(t.options))).toBe(frozen)
    expect(statuses(t.deltas)).toEqual(['image.create:running', 'image.create:failed'])
  })

  it('never loses the failure to the way it is reported', async () => {
    const failWith = async (thrown: unknown, onDelta?: Setup['onDelta']): Promise<unknown> =>
      await rejectionOf(
        runKtCanvasChat(
          setup({
            onDelta,
            tool: async () => {
              throw thrown
            },
            turn: async (turn) => {
              await turn
                .callTool('image.create', {}, new AbortController().signal)
                .catch(() => undefined)
              turn.onEvent({ type: 'tool-start', jobId: 'late', name: 'image.create', args: {} })
              return turn.signal.aborted ? 'cancelled' : 'completed'
            }
          }).options
        )
      )
    const failure = new Error('no credit')
    let shown = 0
    expect(
      await failWith(failure, () => {
        shown += 1
        throw new Error('window is gone')
      })
    ).toBe(failure)
    expect(shown).toBe(1)
    const frozen = Object.freeze(new Error('frozen'))
    expect(await failWith(frozen)).toBe(frozen)
    expect(String(await failWith('plain text'))).toBe('Error: plain text')
    expect(String(await failWith(Object.create(null)))).toBe('Error: The tool failed.')
  })

  describe('several tools at once', () => {
    const later = (ms = 20): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

    it('runs tools that act one after another, and those that only look right away', async () => {
      const log: string[] = []
      const t = setup({
        tool: async (_route, name) => {
          log.push(`start ${name}`)
          if (name !== 'canvas.status') await later()
          log.push(`end ${name}`)
          return { content: 'ok' }
        },
        turn: async (turn) => {
          await Promise.all([
            runTool(turn, 'job-1', 'video.create'),
            runTool(turn, 'job-2', 'image.create'),
            runTool(turn, 'job-3', 'canvas.status')
          ])
          return 'completed'
        }
      })
      await runKtCanvasChat(t.options)
      expect(log.filter((line) => !line.includes('canvas.status'))).toEqual([
        'start video.create',
        'end video.create',
        'start image.create',
        'end image.create'
      ])
      expect(log.indexOf('end canvas.status')).toBeLessThan(log.indexOf('end video.create'))
    })

    it('lets the one that runs finish, and starts none that waits after a failure', async () => {
      let cutOff = false
      const t = setup({
        tool: async (_route, name, _args, options) => {
          await later()
          if (name === 'image.create') throw new Error('no such workflow')
          cutOff = options.signal.aborted
          return { content: 'submitted' }
        },
        turn: async (turn) => {
          await Promise.all([
            runTool(turn, 'job-1', 'video.create'),
            runTool(turn, 'job-2', 'image.create'),
            runTool(turn, 'job-3', 'canvas.export')
          ])
          return 'cancelled'
        }
      })
      const error = await rejectionOf(runKtCanvasChat(t.options))
      expect(String(error)).toBe('Error: no such workflow')
      expect(cutOff).toBe(false)
      expect(t.calls.map((item) => item.call[1])).toEqual(['video.create', 'image.create'])
      expect(historyOf(error).slice(0, 2)).toMatchObject([
        { toolName: 'video.create', status: 'completed', content: 'submitted' },
        { toolName: 'image.create', status: 'failed', error: 'no such workflow' }
      ])
    })

    it('goes on when a call that still waits loses its connection: nothing was submitted', async () => {
      const connection = new AbortController()
      const t = setup({
        tool: async () => {
          await later()
          return { content: 'ok' }
        },
        turn: async (turn) => {
          const first = runTool(turn, 'job-1', 'video.create')
          const second = runTool(turn, 'job-2', 'image.create', {}, connection.signal)
          connection.abort()
          await Promise.all([first, second])
          expect(turn.signal.aborted).toBe(false)
          turn.onEvent({ type: 'text', text: 'going on' })
          return 'completed'
        }
      })
      expect((await runKtCanvasChat(t.options)).content).toBe('going on')
      expect(t.calls.map((item) => item.call[1])).toEqual(['video.create'])
    })
  })

  describe('the limit of tool calls in one turn', () => {
    const LIMIT_TEXT = 'Stopped after 64 tool calls in one turn. Send another message to continue.'
    const look = async (turn: AgentTurn, times: number): Promise<string> => {
      let last = ''
      for (let index = 0; index < times; index += 1)
        last = await runTool(turn, `look-${index}`, 'canvas.status')
      return last
    }

    it('allows 64 calls', async () => {
      const t = setup({
        turn: async (turn) => {
          await look(turn, 64)
          expect(turn.signal.aborted).toBe(false)
          return 'completed'
        }
      })
      await runKtCanvasChat(t.options)
      expect(t.calls).toHaveLength(64)
    })

    it.each([
      ['the turn is stopped', false],
      ['something else fails while the turn ends', true]
    ])('ends the turn at the 65th and says why when %s', async (_label, breaks) => {
      const t = setup({
        turn: async (turn) => {
          await look(turn, 65)
          expect(turn.signal.aborted).toBe(true)
          if (breaks) throw new Error('could not save')
          return 'cancelled'
        }
      })
      const error = await rejectionOf(runKtCanvasChat(t.options))
      expect(String(error)).toBe(`Error: ${LIMIT_TEXT}`)
      expect(historyOf(error)).toHaveLength(65)
      expect(t.calls).toHaveLength(64)
    })

    it('waits for the tool that acts, and starts nothing new meanwhile', async () => {
      let refused = ''
      let cutOff = true
      let release = (): void => {}
      const released = new Promise<void>((resolve) => {
        release = resolve
      })
      const t = setup({
        tool: async (_route, name, _args, options) => {
          if (name !== 'video.create') return { content: 'ok' }
          await released
          cutOff = options.signal.aborted
          return { content: 'submitted' }
        },
        turn: async (turn) => {
          const video = runTool(turn, 'job-1', 'video.create')
          refused = await look(turn, 64)
          expect(turn.signal.aborted).toBe(false)
          release()
          expect(await video).toBe('submitted')
          await later(0)
          expect(turn.signal.aborted).toBe(true)
          return 'cancelled'
        }
      })
      const later = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
      const error = await rejectionOf(runKtCanvasChat(t.options))
      expect(String(error)).toBe(`Error: ${LIMIT_TEXT}`)
      expect(refused).toBe(`[MCP Error] ${LIMIT_TEXT}`)
      expect(cutOff).toBe(false)
      expect(historyOf(error)[0]).toMatchObject({ toolName: 'video.create', status: 'completed' })
    })

    it('lets a stop by the user win', async () => {
      const reason = new Error('stopped by the user')
      const abort = new AbortController()
      const t = setup({
        abort,
        turn: async (turn) => {
          await look(turn, 65)
          abort.abort(reason)
          return 'cancelled'
        }
      })
      expect(await rejectionOf(runKtCanvasChat(t.options))).toBe(reason)
    })
  })
})
