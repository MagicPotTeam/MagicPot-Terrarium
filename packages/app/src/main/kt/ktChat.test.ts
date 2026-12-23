import { describe, expect, it } from 'vitest'
import type { LLMChatReq } from '@shared/api/svcLLMProxy'
import type { LLMAPIProfile } from '@shared/config/config'
import type { LLMDeltaEvent } from '@shared/llm/types'
import type { KtAgent } from './ktAgent'
import type { KtCanvasCall } from './ktCanvasServer'
import { runKtChat } from './ktChat'

type RunOptions = Parameters<typeof runKtChat>[0]
type RunTurn = KtAgent['runTurn']
type AgentTurn = Parameters<RunTurn>[0]
type ApproveInput = Parameters<RunOptions['approve']>[0]

const baseProfile = (overrides: Partial<LLMAPIProfile> = {}): LLMAPIProfile => ({
  id: 'profile-1',
  model_name: 'gpt-4o-mini',
  base_url: 'https://proxy.example/v1/chat/completions',
  api_key: 'sk-test-secret',
  ...overrides
})

const baseReq = (overrides: Partial<LLMChatReq> = {}): LLMChatReq => ({
  conversationId: 'conv-1',
  messages: [{ role: 'user', content: 'hello' }],
  ...overrides
})

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const metadataOf = (error: unknown): Record<string, unknown> | undefined => {
  if (!(error instanceof Error)) return undefined
  const descriptor = Object.getOwnPropertyDescriptor(error, 'metadata')
  return descriptor !== undefined && isRecord(descriptor.value) ? descriptor.value : undefined
}

const toolHistoryOf = (metadata: unknown): unknown[] => {
  if (!isRecord(metadata)) throw new Error('missing metadata')
  const history = metadata.toolHistory
  if (!Array.isArray(history)) throw new Error('missing toolHistory')
  return history
}

const makeAgent = (
  handler: (turn: AgentTurn) => Promise<'completed' | 'cancelled'>
): { agent: Pick<KtAgent, 'runTurn'>; turns: AgentTurn[] } => {
  const turns: AgentTurn[] = []
  const agent: Pick<KtAgent, 'runTurn'> = {
    runTurn: async (turn) => {
      turns.push(turn)
      return await handler(turn)
    }
  }
  return { agent, turns }
}

const baseCallTool: KtCanvasCall = async () => 'ok'

const makeOptions = (overrides: Partial<RunOptions> = {}): RunOptions => ({
  req: baseReq(),
  userKeys: ['key-1'],
  profile: baseProfile(),
  workDir: '/work/dir',
  agent: { runTurn: async () => 'completed' },
  callTool: baseCallTool,
  approve: async () => undefined,
  signal: new AbortController().signal,
  onDelta: () => undefined,
  ...overrides
})

const rejectionOf = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('promise unexpectedly resolved')
}

describe('runKtChat ordering, prepare, and completion', () => {
  it('throws signal.reason without touching the agent when the signal is already aborted', async () => {
    const reason = new Error('already stopped')
    const abort = new AbortController()
    abort.abort(reason)
    const agent = makeAgent(async () => 'completed')
    const deltas: LLMDeltaEvent[] = []
    const error = await rejectionOf(
      runKtChat(
        makeOptions({
          userKeys: [],
          agent: agent.agent,
          signal: abort.signal,
          onDelta: (event) => deltas.push(event)
        })
      )
    )
    expect(error).toBe(reason)
    expect(agent.turns).toHaveLength(0)
    expect(deltas).toHaveLength(0)
  })

  it('validates userKeys and conversationId before touching the agent', async () => {
    const agent = makeAgent(async () => 'completed')
    const badKeys = await rejectionOf(
      runKtChat(makeOptions({ userKeys: ['ok', null], agent: agent.agent }))
    )
    expect(badKeys).toBeInstanceOf(Error)
    if (badKeys instanceof Error) {
      expect(badKeys.message).toBe('The last userKeys entry cannot be null.')
    }
    const noConversation = await rejectionOf(
      runKtChat(makeOptions({ req: baseReq({ conversationId: '' }), agent: agent.agent }))
    )
    expect(noConversation).toBeInstanceOf(Error)
    if (noConversation instanceof Error) {
      expect(noConversation.message).toBe('A conversation id is required for KohakuTerrarium.')
    }
    expect(agent.turns).toHaveLength(0)
  })

  it('does not call prepare before the agent calls it and passes the exact turn fields', async () => {
    const unsupportedReq = baseReq({
      messages: [
        {
          role: 'user',
          content: 'look',
          attachments: [{ type: 'file', url: 'https://files.example/a.pdf', fileName: 'a.pdf' }]
        }
      ]
    })
    let prepareError: unknown = null
    const agent = makeAgent(async (turn) => {
      expect(turn.prepare).toBeTypeOf('function')
      try {
        turn.prepare(0)
      } catch (error) {
        prepareError = error
      }
      turn.onEvent({ type: 'text', text: 'not calling prepare until now' })
      return 'completed'
    })
    const result = await runKtChat(
      makeOptions({ req: unsupportedReq, userKeys: ['k1'], agent: agent.agent })
    )
    expect(prepareError).toBeInstanceOf(Error)
    if (prepareError instanceof Error) {
      expect(prepareError.message).toBe(
        'Only image attachments are supported with KohakuTerrarium.'
      )
    }
    expect(result.content).toBe('not calling prepare until now')

    const validReq = baseReq({
      messages: [
        { role: 'user', content: 'first' },
        { role: 'assistant', content: 'answer' },
        { role: 'user', content: 'last' }
      ]
    })
    const callTool: KtCanvasCall = async () => 'called'
    const signal = new AbortController().signal
    const approve = async (): Promise<void> => undefined
    const turns = makeAgent(async (turn) => {
      expect(turn.conversationId).toBe('conv-1')
      expect(turn.workDir).toBe('/work/dir')
      expect(turn.userKeys).toEqual(['k1', null, 'k2'])
      expect(turn.signal).toBe(signal)
      expect(turn.callTool).toBe(callTool)
      expect(turn.confirm).toBeTypeOf('function')
      expect(turn.onEvent).toBeTypeOf('function')
      const prepared = turn.prepare(1)
      expect(prepared.content).toEqual([
        { type: 'text', text: 'first' },
        { type: 'text', text: 'last' }
      ])
      expect(prepared.model.endpoint).toBe('https://proxy.example/v1/chat/completions')
      expect(prepared.contextTokens).toBe(128000)
      turn.onEvent({ type: 'text', text: 'done' })
      return 'completed'
    })
    const validResult = await runKtChat(
      makeOptions({
        req: validReq,
        userKeys: ['k1', null, 'k2'],
        agent: turns.agent,
        callTool,
        approve,
        signal
      })
    )
    expect(validResult).toEqual({ content: 'done', finishReason: 'stop' })
  })

  it('sends text-delta events with the existing Agent fields and returns completed text', async () => {
    const deltas: LLMDeltaEvent[] = []
    const agent = makeAgent(async (turn) => {
      turn.onEvent({ type: 'text', text: '你' })
      turn.onEvent({ type: 'text', text: '好' })
      return 'completed'
    })
    const result = await runKtChat(
      makeOptions({ agent: agent.agent, onDelta: (event) => deltas.push(event) })
    )
    expect(deltas).toEqual([
      { type: 'text-delta', delta: '你' },
      { type: 'text-delta', delta: '好' }
    ])
    expect(result).toEqual({ content: '你好', finishReason: 'stop' })
    expect(Object.hasOwn(result, 'metadata')).toBe(false)
  })

  it('throws the empty-reply error with metadata when completed without text or tools', async () => {
    const agent = makeAgent(async (turn) => {
      turn.onEvent({ type: 'text', text: '   \n' })
      return 'completed'
    })
    const error = await rejectionOf(runKtChat(makeOptions({ agent: agent.agent })))
    expect(error).toBeInstanceOf(Error)
    if (!(error instanceof Error)) return
    expect(error.message).toBe('KohakuTerrarium ended the turn without a reply.')
    const metadata = metadataOf(error)
    expect(metadata?.runId).toMatch(/^run-[0-9a-f-]+$/)
    expect(toolHistoryOf(metadata)).toEqual([])
  })

  it('returns tool metadata and emits tool-status events whose history copies do not mutate', async () => {
    const deltas: LLMDeltaEvent[] = []
    const agent = makeAgent(async (turn) => {
      turn.onEvent({
        type: 'tool-start',
        jobId: 'job-1',
        name: 'read',
        args: { path: 'a.txt' }
      })
      turn.onEvent({
        type: 'tool-done',
        jobId: 'job-1',
        name: 'read',
        output: 'contents'
      })
      return 'completed'
    })
    const result = await runKtChat(
      makeOptions({ agent: agent.agent, onDelta: (event) => deltas.push(event) })
    )
    expect(deltas).toHaveLength(2)
    const first = deltas[0]
    const second = deltas[1]
    if (first === undefined || second === undefined) throw new Error('missing deltas')
    expect(first.type).toBe('tool-status')
    expect(first.delta).toBe('')
    expect(first.toolStatus).toEqual({
      runId: expect.stringMatching(/^run-[0-9a-f-]+$/),
      toolCallId: 'job-1',
      toolName: 'read',
      status: 'running'
    })
    const runId = first.toolStatus?.runId
    expect(second).toEqual({
      type: 'tool-status',
      delta: '',
      toolStatus: {
        runId,
        toolCallId: 'job-1',
        toolName: 'read',
        status: 'completed'
      },
      metadata: {
        runId,
        toolHistory: [
          {
            runId,
            toolCallId: 'job-1',
            toolName: 'read',
            args: { path: 'a.txt' },
            status: 'completed',
            content: 'contents'
          }
        ]
      }
    })
    expect(first.metadata).toEqual({
      runId,
      toolHistory: [
        {
          runId,
          toolCallId: 'job-1',
          toolName: 'read',
          args: { path: 'a.txt' },
          status: 'running'
        }
      ]
    })
    expect(result).toEqual({
      content: '',
      finishReason: 'stop',
      metadata: {
        runId,
        toolHistory: [
          {
            runId,
            toolCallId: 'job-1',
            toolName: 'read',
            args: { path: 'a.txt' },
            status: 'completed',
            content: 'contents'
          }
        ]
      }
    })
  })
})

describe('runKtChat cancellation, errors, and confirmation', () => {
  it('throws the same signal.reason, stops onDelta, and records cancelled tool history', async () => {
    const abort = new AbortController()
    const reason = new Error('user pressed stop')
    const deltas: LLMDeltaEvent[] = []
    const agent = makeAgent(async (turn) => {
      turn.onEvent({ type: 'tool-start', jobId: 'job-1', name: 'read', args: {} })
      abort.abort(reason)
      turn.onEvent({ type: 'text', text: 'late' })
      return 'cancelled'
    })
    const error = await rejectionOf(
      runKtChat(
        makeOptions({
          agent: agent.agent,
          signal: abort.signal,
          onDelta: (event) => deltas.push(event)
        })
      )
    )
    expect(error).toBe(reason)
    expect(deltas).toHaveLength(1)
    expect(deltas[0]?.type).toBe('tool-status')
    expect(deltas[0]?.toolStatus?.status).toBe('running')
    const metadata = metadataOf(reason)
    expect(metadata?.runId).toMatch(/^run-[0-9a-f-]+$/)
    expect(toolHistoryOf(metadata)).toEqual([
      expect.objectContaining({
        toolCallId: 'job-1',
        status: 'cancelled',
        error: 'Tool did not finish.'
      })
    ])
  })

  it('rethrows a non-Error signal reason unchanged', async () => {
    const abort = new AbortController()
    const reason = 'plain stop reason'
    abort.abort(reason)
    const agent = makeAgent(async () => 'cancelled')
    const error = await rejectionOf(
      runKtChat(makeOptions({ agent: agent.agent, signal: abort.signal }))
    )
    expect(error).toBe(reason)
  })

  it('throws KohakuTerrarium was stopped when cancelled without an aborted signal and includes metadata', async () => {
    const agent = makeAgent(async (turn) => {
      turn.onEvent({ type: 'tool-start', jobId: 'job-1', name: 'read', args: {} })
      return 'cancelled'
    })
    const deltas: LLMDeltaEvent[] = []
    const error = await rejectionOf(
      runKtChat(makeOptions({ agent: agent.agent, onDelta: (event) => deltas.push(event) }))
    )
    expect(error).toBeInstanceOf(Error)
    if (!(error instanceof Error)) return
    expect(error.message).toBe('KohakuTerrarium was stopped.')
    const metadata = metadataOf(error)
    expect(metadata?.runId).toMatch(/^run-[0-9a-f-]+$/)
    expect(toolHistoryOf(metadata)).toEqual([
      expect.objectContaining({ toolCallId: 'job-1', status: 'cancelled' })
    ])
    expect(deltas).toHaveLength(1)
    expect(deltas[0]?.toolStatus?.status).toBe('running')
    const noToolError = await rejectionOf(
      runKtChat(makeOptions({ agent: makeAgent(async () => 'cancelled').agent }))
    )
    expect(toolHistoryOf(metadataOf(noToolError))).toEqual([])
  })

  it('rethrows the same Error from the agent with metadata attached and preserves other fields', async () => {
    const agentError = Object.assign(new Error('agent failed'), { code: 'E_AGENT' })
    const agent = makeAgent(async (turn) => {
      turn.onEvent({ type: 'tool-start', jobId: 'job-1', name: 'read', args: {} })
      throw agentError
    })
    const deltas: LLMDeltaEvent[] = []
    const error = await rejectionOf(
      runKtChat(makeOptions({ agent: agent.agent, onDelta: (event) => deltas.push(event) }))
    )
    expect(error).toBe(agentError)
    expect(agentError.code).toBe('E_AGENT')
    const metadata = metadataOf(agentError)
    expect(metadata?.runId).toMatch(/^run-[0-9a-f-]+$/)
    expect(toolHistoryOf(metadata)).toEqual([
      expect.objectContaining({ toolCallId: 'job-1', status: 'failed' })
    ])
    expect(deltas).toHaveLength(2)
    expect(deltas[1]?.toolStatus?.status).toBe('failed')
  })

  it('rethrows a non-Error agent failure unchanged without attaching metadata', async () => {
    const thrown = { reason: 'plain value' }
    const agent = makeAgent(async () => {
      throw thrown
    })
    const error = await rejectionOf(runKtChat(makeOptions({ agent: agent.agent })))
    expect(error).toBe(thrown)
    expect(Object.hasOwn(thrown, 'metadata')).toBe(false)
  })

  it('parses confirm requests, passes the confirm signal to approve, and denies malformed requests', async () => {
    const confirmSignal = new AbortController().signal
    const approvals: ApproveInput[] = []
    const results: boolean[] = []
    const approve = async (input: ApproveInput): Promise<void> => {
      approvals.push(input)
      if (input.toolName === 'deny') throw new Error('denied')
    }
    const agent = makeAgent(async (turn) => {
      results.push(
        await turn.confirm(
          { id: '1', prompt: 'Allow read?', detail: '{"path":"a.txt","nested":{"x":1}}' },
          confirmSignal
        )
      )
      results.push(
        await turn.confirm({ id: '2', prompt: 'Allow deny?', detail: '{"x":1}' }, confirmSignal)
      )
      results.push(await turn.confirm({ id: '3', prompt: 'Allow ?', detail: '{}' }, confirmSignal))
      results.push(await turn.confirm({ id: '4', prompt: 'Other', detail: '{}' }, confirmSignal))
      results.push(
        await turn.confirm({ id: '5', prompt: 'Allow read?', detail: 'not-json' }, confirmSignal)
      )
      results.push(
        await turn.confirm({ id: '6', prompt: 'Allow read?', detail: '[]' }, confirmSignal)
      )
      results.push(
        await turn.confirm({ id: '7', prompt: 'Allow read?', detail: 'null' }, confirmSignal)
      )
      turn.onEvent({ type: 'text', text: 'confirmed' })
      return 'completed'
    })
    const result = await runKtChat(
      makeOptions({ agent: agent.agent, approve, onDelta: () => undefined })
    )
    expect(results).toEqual([true, false, false, false, false, false, false])
    expect(approvals).toEqual([
      {
        toolName: 'read',
        args: { path: 'a.txt', nested: { x: 1 } },
        signal: confirmSignal
      },
      {
        toolName: 'deny',
        args: { x: 1 },
        signal: confirmSignal
      }
    ])
    expect(result.content).toBe('confirmed')
  })
})
