import { describe, expect, it, vi } from 'vitest'
import type { ServiceInvocationContext } from '@shared/api/apiUtils/serviceInvocation'
import { MAX_AGENT_TOOL_CALLS } from '@shared/llm/nativeTools'
import { TERMINAL_APPROVAL_DENIED } from '../magicAgentPlatform2/terminalApprovalCoordinator'
import { startKtPanelTurn } from './ktPanelTurn'

/** Tools that a test makes MagicPot run without asking: none of those that act is so today. */
const asksNothing = vi.hoisted(() => new Set<string>())
vi.mock('../magicAgentRuntime/tools/helpers', async (original) => {
  const actual = await original<typeof import('../magicAgentRuntime/tools/helpers')>()
  return {
    ...actual,
    requiresCreativeMutationAuthorization: (
      tool: Parameters<typeof actual.requiresCreativeMutationAuthorization>[0] & { name?: string }
    ) => !asksNothing.has(tool.name ?? '') && actual.requiresCreativeMutationAuthorization(tool)
  }
})

const invocation: ServiceInvocationContext = { methodName: 'svcKtPanel.post', senderId: 7 }

const deferred = <T>() => {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve
    reject = onReject
  })
  return { promise, resolve, reject }
}

const setup = (
  run: (name: string, signal: AbortSignal) => Promise<string>,
  { confirmsAtOnce = true } = {}
) => {
  /** The user's answers to the confirmations that are waiting. */
  const confirms: Array<() => void> = []
  const project = new AbortController()
  const dispose = vi.fn()
  const stop = vi.fn()
  const admitted: string[] = []
  const prepareCanvas = vi.fn(() => ({
    signal: project.signal,
    toolProvider: { listTools: () => [], callTool: vi.fn() },
    dispose,
    admission: {
      run: <T>(
        tool: string,
        _signal: AbortSignal | undefined,
        operation: () => Promise<T>,
        approved?: () => void
      ) => {
        admitted.push(tool)
        const running = operation()
        if (approved && confirmsAtOnce) approved()
        else if (approved) confirms.push(approved)
        return running
      }
    }
  }))
  const callTool = vi.fn(async (_route, name: string, _args, options: { signal: AbortSignal }) => ({
    content: await run(name, options.signal)
  }))
  const turn = (more: { lock?: Parameters<typeof startKtPanelTurn>[0]['lock'] } = {}) =>
    startKtPanelTurn({
      ...more,
      projectId: 'project-1',
      conversationId: 'general_1',
      invocation,
      stop,
      prepareCanvas,
      getRuntime: () => ({ callTool })
    })
  return { project, dispose, stop, admitted, confirms, prepareCanvas, callTool, turn }
}
const live = () => new AbortController().signal

describe('a turn of the KohakuTerrarium panel', () => {
  it('asks for the canvas of the open project, for the window of the latest message', async () => {
    const t = setup(async () => 'ok')
    const turn = t.turn()
    expect(await turn.callTool('canvas.status', {}, live())).toBe('ok')
    expect(t.prepareCanvas).toHaveBeenCalledWith(
      {
        conversationId: 'general_1',
        route: expect.objectContaining({
          channel: 'canvas',
          scopeType: 'thread',
          scopeId: 'project-1'
        })
      },
      invocation
    )
    expect(t.admitted).toEqual(['canvas.status'])
  })

  it('refuses a tool that is not one of the canvas', async () => {
    const t = setup(async () => 'ok')
    await expect(t.turn().callTool('agent.terminal.run', {}, live())).rejects.toThrow(
      'not available'
    )
    expect(t.callTool).not.toHaveBeenCalled()
    expect(t.stop).not.toHaveBeenCalled()
  })

  it('hands the failure of a tool that only looks back to the model', async () => {
    const t = setup(async () => {
      throw new Error('no canvas')
    })
    await expect(t.turn().callTool('canvas.status', {}, live())).rejects.toThrow('no canvas')
    expect(t.stop).not.toHaveBeenCalled()
  })

  it('ends the turn once when a tool that acts fails, and starts no other', async () => {
    const t = setup(async () => {
      throw new Error('denied by the user')
    })
    const turn = t.turn()
    const first = turn.callTool('canvas.export', {}, live())
    const second = turn.callTool('image.create', {}, live())
    await expect(first).rejects.toThrow('denied by the user')
    await expect(second).rejects.toThrow('denied by the user')
    expect(t.callTool).toHaveBeenCalledTimes(1)
    expect(t.stop).toHaveBeenCalledTimes(1)
    expect(t.stop.mock.calls[0]?.[0]).toMatchObject({ message: 'denied by the user' })
  })

  it('runs tools that act one after another', async () => {
    const gate = deferred<string>()
    const t = setup((name) => (name === 'canvas.export' ? gate.promise : Promise.resolve('second')))
    const turn = t.turn()
    const first = turn.callTool('canvas.export', {}, live())
    const second = turn.callTool('image.create', {}, live())
    await vi.waitFor(() => expect(t.callTool).toHaveBeenCalledTimes(1))
    gate.resolve('first')
    expect(await Promise.all([first, second])).toEqual(['first', 'second'])
  })

  it('stops after the limit of tool calls, but not in the middle of one that acts', async () => {
    const gate = deferred<string>()
    const t = setup(() => gate.promise)
    const turn = t.turn()
    for (let i = 0; i < MAX_AGENT_TOOL_CALLS; i += 1) turn.toolStarted(`job-${i}`)
    turn.toolStarted('job-0')
    const acting = turn.callTool('canvas.export', {}, live())
    await vi.waitFor(() => expect(t.callTool).toHaveBeenCalledTimes(1))
    expect(t.stop).not.toHaveBeenCalled()
    turn.toolStarted('one-too-many')
    await Promise.resolve()
    expect(t.stop).not.toHaveBeenCalled()
    gate.resolve('exported')
    expect(await acting).toBe('exported')
    await vi.waitFor(() => expect(t.stop).toHaveBeenCalledTimes(1))
    expect(String(t.stop.mock.calls[0]?.[0])).toContain(`${MAX_AGENT_TOOL_CALLS} tool calls`)
    await expect(turn.callTool('canvas.status', {}, live())).rejects.toThrow()
  })

  it('ends the turn when the project is closed', async () => {
    const t = setup(async () => 'ok')
    const turn = t.turn()
    t.project.abort(new Error('Agent thread document or request ended.'))
    expect(t.stop).toHaveBeenCalledTimes(1)
    await expect(turn.callTool('canvas.status', {}, live())).rejects.toThrow()
    expect(t.callTool).not.toHaveBeenCalled()
  })

  it('does not start on a project that is already closed', () => {
    const t = setup(async () => 'ok')
    t.project.abort(new Error('gone'))
    expect(() => t.turn()).toThrow('gone')
    expect(t.dispose).toHaveBeenCalledTimes(1)
  })

  it('gives the canvas back at the end, and says nothing more', async () => {
    let seen: AbortSignal | undefined
    const t = setup((_name, signal) => {
      seen = signal
      return new Promise((_resolve, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason))
      )
    })
    const turn = t.turn()
    const cut = turn.callTool('canvas.export', {}, live())
    await vi.waitFor(() => expect(seen).toBeDefined())
    turn.finish()
    turn.finish()
    await expect(cut).rejects.toThrow('ended')
    await expect(turn.callTool('canvas.status', {}, live())).rejects.toThrow('ended')
    t.project.abort(new Error('gone'))
    expect(t.dispose).toHaveBeenCalledTimes(1)
    expect(t.stop).not.toHaveBeenCalled()
  })
})

describe('a failed call in the panel', () => {
  const lock = () => {
    let held = false
    return { held: () => held, failed: vi.fn<(reason: Error) => void>(() => void (held = true)) }
  }

  it('locks what acts instead of ending the turn', async () => {
    const t = setup(async (name) => {
      if (name === 'canvas.status') return 'fine'
      throw new Error('the provider answered 500')
    })
    const locked = lock()
    const turn = t.turn({ lock: locked })
    const first = turn.callTool('canvas.export', {}, live())
    const second = turn.callTool('image.create', {}, live())
    await expect(first).rejects.toThrow(/the provider answered 500 任务可能已经提交并扣费/)
    await expect(second).rejects.toThrow('上一项操作失败')
    expect(t.callTool).toHaveBeenCalledTimes(1)
    expect(locked.failed).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ ktFailure: 'maybe-submitted' })
    )
    expect(t.stop).not.toHaveBeenCalled()
    expect(await turn.callTool('canvas.status', {}, live())).toBe('fine')
  })

  it('knows that a refused confirmation submitted nothing', async () => {
    const t = setup(async () => {
      throw Object.assign(new Error('Terminal approval denied.'), {
        code: TERMINAL_APPROVAL_DENIED
      })
    })
    await expect(
      t.turn({ lock: lock() }).callTool('canvas.export', {}, live())
    ).rejects.toMatchObject({ ktFailure: 'denied' })
  })

  it('locks when a call that acts is cut off, and says that it may have been submitted', async () => {
    const gate = deferred<string>()
    const t = setup(() => gate.promise)
    const locked = lock()
    const caller = new AbortController()
    const call = t.turn({ lock: locked }).callTool('canvas.export', {}, caller.signal)
    await vi.waitFor(() => expect(t.callTool).toHaveBeenCalledTimes(1))
    caller.abort()
    expect(locked.failed).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        ktFailure: 'maybe-submitted',
        message: expect.stringContaining('cut off before its result arrived')
      })
    )
    gate.reject(new Error('aborted'))
    await expect(call).rejects.toThrow('cut off')
    expect(locked.failed).toHaveBeenCalledTimes(1)
  })

  it('passes on what was thrown, as before, where there is no lock', async () => {
    const thrown = new Error('denied by the user')
    const t = setup(async () => {
      throw thrown
    })
    await expect(t.turn().callTool('canvas.export', {}, live())).rejects.toBe(thrown)
    expect(t.stop).toHaveBeenCalledTimes(1)
  })
})

describe('a turn of the panel that ends under its calls', () => {
  const lock = () => ({ held: () => false, failed: vi.fn() })

  it('tells each call whether it may have submitted something', async () => {
    const gate = deferred<string>()
    const t = setup(() => gate.promise)
    const turn = t.turn({ lock: lock() })
    const [first, queued, looks] = [new AbortController(), new AbortController(), live()]
    expect(turn.acting()).toBe(false)
    const calls = [
      turn.callTool('canvas.export', {}, first.signal),
      turn.callTool('image.create', {}, queued.signal),
      turn.callTool('canvas.status', {}, looks)
    ]
    await vi.waitFor(() => expect(t.callTool).toHaveBeenCalledTimes(2))
    expect(turn.acting()).toBe(true)
    expect(turn.cutOffSaid(first.signal)).toContain('可能已经提交')
    expect(turn.cutOffSaid(queued.signal)).toBe('这一轮已停下，本项没有执行。')
    expect(turn.cutOffSaid(looks)).toBe('这一轮已停下，本项没有完成。')
    gate.resolve('done')
    await Promise.all(calls)
    expect(turn.acting()).toBe(false)
  })

  it('tells nothing of its own where there is no lock', async () => {
    const t = setup(async () => 'ok')
    const turn = t.turn()
    const signal = live()
    await turn.callTool('canvas.export', {}, signal)
    expect(turn.cutOffSaid(signal)).toBeUndefined()
  })

  it('keeps folders out of the failure of a tool that only looks, in the panel', async () => {
    const thrown = new Error('cannot read C:\\Users\\me\\My Pictures\\a.png')
    const t = setup(async () => {
      throw thrown
    })
    await expect(t.turn({ lock: lock() }).callTool('canvas.status', {}, live())).rejects.toThrow(
      'cannot read <path>'
    )
    await expect(t.turn().callTool('canvas.status', {}, live())).rejects.toBe(thrown)
  })

  it('says why it stops: the limit of tools, the project that was closed', async () => {
    const limit = setup(async () => 'ok')
    const turn = limit.turn()
    for (let i = 0; i <= MAX_AGENT_TOOL_CALLS; i += 1) turn.toolStarted(`job-${i}`)
    expect(limit.stop.mock.calls[0]?.[0]).toMatchObject({ ktFailure: 'tool-limit' })
    const closed = setup(async () => 'ok')
    closed.turn()
    closed.project.abort(new Error('The project was closed.'))
    expect(closed.stop.mock.calls[0]?.[0]).toMatchObject({ ktFailure: 'project-closed' })
  })
})

describe('a call that waits for the user to confirm it', () => {
  const lock = () => ({ held: () => false, failed: vi.fn() })
  const waiting = async (more: Parameters<ReturnType<typeof setup>['turn']>[0]) => {
    const gate = deferred<string>()
    const t = setup(() => gate.promise, { confirmsAtOnce: false })
    const turn = t.turn(more)
    const call = new AbortController()
    const calling = turn.callTool('canvas.export', {}, call.signal).catch(() => undefined)
    await vi.waitFor(() => expect(t.callTool).toHaveBeenCalledOnce())
    return { t, turn, call, gate, calling }
  }

  it('has not begun, until the user confirms', async () => {
    const { t, turn, call, gate, calling } = await waiting({ lock: lock() })
    expect(turn.acting()).toBe(false)
    expect(turn.cutOffSaid(call.signal)).toBe('这一轮已停下，本项没有执行。')
    t.confirms[0]()
    t.confirms[0]()
    expect(turn.acting()).toBe(true)
    expect(turn.cutOffSaid(call.signal)).toContain('可能已经提交')
    gate.resolve('done')
    await calling
    expect(turn.acting()).toBe(false)
  })

  it.each([
    [false, 'not-submitted', '没有做'],
    [true, 'maybe-submitted', '扣费']
  ])('cut off with the confirmation given %s is %s', async (given, code, words) => {
    const held = lock()
    const { t, call } = await waiting({ lock: held })
    if (given) t.confirms[0]()
    call.abort()
    expect(held.failed).toHaveBeenCalledOnce()
    const [failure] = held.failed.mock.calls[0]
    expect(failure).toMatchObject({ ktFailure: code })
    expect(failure.message).toContain(words)
    // The reason carries the words of the cut, which must say the same as the advice after them.
    expect(failure.message).toContain(
      given ? 'may already have been submitted' : 'was cut off before it was run'
    )
    if (!given) expect(failure.message).not.toMatch(/扣费|may already have been submitted/)
  })

  it('keeps the old words where there is no lock', async () => {
    const { t, call } = await waiting({})
    call.abort()
    expect(t.stop.mock.calls[0]?.[0]?.message).toContain('may already have been submitted')
  })

  it('is not waited for where the tool asks nothing', async () => {
    asksNothing.add('canvas.export')
    try {
      const { turn, call, gate, calling } = await waiting({ lock: lock() })
      expect(turn.acting()).toBe(true)
      expect(turn.cutOffSaid(call.signal)).toContain('可能已经提交')
      gate.resolve('done')
      await calling
    } finally {
      asksNothing.clear()
    }
  })
})
