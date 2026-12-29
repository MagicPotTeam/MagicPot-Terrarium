import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { KtCanvasCall } from './ktCanvasServer'
import { createKtPanelTurns, type KtPanelLock, type KtPanelTurnsDeps } from './ktPanelTurns'

const ID = 'general_1'
const GRACE = 1000
const RECHECK = 5000

const setup = (over: Partial<KtPanelTurnsDeps> = {}) => {
  const log: string[] = []
  const state = { busy: true as boolean | Error }
  const turns: {
    stop(reason: Error): void
    toolStarted: ReturnType<typeof vi.fn>
    finish: ReturnType<typeof vi.fn>
  }[] = []
  /** What a tool call of KohakuTerrarium would find. */
  let canvas = 0
  let most = 0
  /** The way to the canvas that each turn gave KohakuTerrarium. */
  const handed: KtCanvasCall[] = []
  /** The lock that each turn was given. */
  const locks: KtPanelLock[] = []
  const deps: KtPanelTurnsDeps = {
    checkGate: async () => void log.push('gate'),
    setModelRoute: async () => void log.push('route'),
    beginTurn: async (_id, stop, lock) => {
      locks.push(lock)
      log.push('begin')
      const turn = { stop, callTool: vi.fn(), toolStarted: vi.fn(), finish: vi.fn() }
      turns.push(turn)
      return turn
    },
    openCanvas: (_id, callTool) => {
      handed.push(callTool)
      log.push('canvas')
      canvas += 1
      most = Math.max(most, canvas)
      let open = true
      return () => {
        if (open) canvas -= 1
        open = false
      }
    },
    interrupt: async () => void log.push('interrupt'),
    cancelCanvasCall: () => undefined,
    cutModel: () => void log.push('cut'),
    isBusy: async () => {
      if (state.busy instanceof Error) throw state.busy
      return state.busy
    },
    stopGraceMs: GRACE,
    recheckMs: RECHECK,
    ...over
  }
  const panel = createKtPanelTurns(deps)
  const request = (hasTools = true, signal = new AbortController().signal) =>
    panel.admit(ID, { hasTools, signal })
  return {
    deps,
    log,
    state,
    turns,
    panel,
    request,
    handed,
    locks,
    canvas: () => canvas,
    most: () => most
  }
}
const gate = () => {
  let open!: () => void
  const promise = new Promise<void>((resolve) => (open = resolve))
  return { promise, open }
}
const tick = () => vi.advanceTimersByTimeAsync(0)
/** A request that comes after a stop is held for the grace before it is refused. */
const refusedAfterGrace = async (asked: Promise<void>) => {
  const refused = expect(asked).rejects.toThrow('stopped')
  await vi.advanceTimersByTimeAsync(GRACE)
  await refused
}

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

describe('the first model request of a turn', () => {
  it('goes out only after everything is checked and the canvas is open', async () => {
    const beginning = gate()
    const t = setup({
      beginTurn: async () => {
        await beginning.promise
        return { callTool: vi.fn(), toolStarted: vi.fn(), finish: vi.fn() }
      }
    })
    let out = false
    const asked = t.request().then(() => (out = true))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(out).toBe(false)
    beginning.open()
    await asked
    expect(t.log).toEqual(['gate', 'route', 'canvas'])
    expect(t.canvas()).toBe(1)
  })

  it.each(['checkGate', 'setModelRoute', 'beginTurn', 'openCanvas'] as const)(
    'does not go out when %s fails, and nothing stays open',
    async (step) => {
      let fail = true
      const t = setup()
      const failing = setup({
        ...t.deps,
        [step]: (...args: never[]) => {
          if (fail) throw new Error(`no ${step}`)
          return (t.deps[step] as (...given: never[]) => unknown)(...args)
        }
      })
      await expect(failing.request()).rejects.toThrow(`no ${step}`)
      expect(t.canvas()).toBe(0)
      for (const turn of t.turns) expect(turn.finish).toHaveBeenCalledTimes(1)
      fail = false
      await expect(failing.request()).resolves.toBeUndefined()
      expect(t.canvas()).toBe(1)
    }
  )

  it('opens one turn for requests that come together or later in the same turn', async () => {
    const t = setup()
    await Promise.all([t.request(), t.request()])
    await t.request()
    t.panel.started(ID)
    await tick()
    expect(t.turns).toHaveLength(1)
    expect(t.canvas()).toBe(1)
  })

  it('opens none to shorten a conversation', async () => {
    const t = setup()
    await t.request(false)
    expect(t.log).toEqual(['route'])
    expect(t.canvas()).toBe(0)
  })

  it('leaves nothing open when it was cancelled meanwhile', async () => {
    const checking = gate()
    const t = setup({ checkGate: () => checking.promise })
    const request = new AbortController()
    const asked = t.request(true, request.signal)
    const refused = expect(asked).rejects.toThrow('cancelled')
    request.abort()
    t.panel.ended(ID)
    checking.open()
    await refused
    expect(t.turns).toHaveLength(0)
    expect(t.canvas()).toBe(0)
  })
})

describe('a turn', () => {
  it('that KohakuTerrarium begins by itself is opened like any other', async () => {
    const t = setup()
    t.panel.started(ID)
    await tick()
    expect(t.log).toEqual(['gate', 'route', 'begin', 'canvas'])
  })

  it('that may not begin is stopped', async () => {
    const t = setup({ checkGate: () => Promise.reject(new Error('no plugin')) })
    t.panel.started(ID)
    await tick()
    expect(t.log).toEqual(['interrupt'])
    expect(t.canvas()).toBe(0)
  })

  it('gives the canvas back when it ends, and the next one is checked again', async () => {
    const t = setup()
    await t.request()
    t.panel.ended(ID)
    t.panel.ended(ID)
    expect(t.canvas()).toBe(0)
    expect(t.turns[0]!.finish).toHaveBeenCalledTimes(1)
    await t.request()
    expect(t.log.filter((step) => step === 'gate')).toHaveLength(2)
    expect(t.canvas()).toBe(1)
  })

  it('is open again after the late end of the one before', async () => {
    const t = setup()
    await t.request()
    await t.request() // Already of the second turn; the end of the first is still on its way.
    t.panel.ended(ID)
    expect(t.canvas()).toBe(0)
    t.panel.started(ID)
    await tick()
    expect(t.canvas()).toBe(1)
    t.panel.ended(ID)
    expect(t.canvas()).toBe(0)
    expect(t.most()).toBe(1)
  })

  it('is not lost when that end comes while it is opening', async () => {
    const checking = gate()
    let first = true
    const t = setup({
      checkGate: async () => {
        if (first) await checking.promise
        first = false
      }
    })
    const asked = t.request()
    t.panel.ended(ID)
    checking.open()
    await asked
    expect(t.canvas()).toBe(1)
    expect(t.turns).toHaveLength(1)
  })

  it('counts each tool once, from the first, and starts at none', async () => {
    const beginning = gate()
    const t = setup({ checkGate: () => beginning.promise })
    t.panel.toolStarted(ID, 'before')
    const asked = t.request()
    t.panel.toolStarted(ID, 'early')
    beginning.open()
    await asked
    t.panel.toolStarted(ID, 'early')
    t.panel.toolStarted(ID, 'a')
    t.panel.toolStarted(ID, 'a')
    expect(t.turns[0]!.toolStarted.mock.calls).toEqual([['early'], ['a']])
    t.panel.ended(ID)
    t.panel.toolStarted(ID, 'after')
    await t.request()
    t.panel.toolStarted(ID, 'a')
    expect(t.turns[1]!.toolStarted.mock.calls).toEqual([['a']])
  })
})

describe('a canvas call that goes on while KohakuTerrarium is at rest', () => {
  /** A turn with one canvas call that returns when told to. */
  const calling = async () => {
    const returns = gate()
    const t = setup({
      beginTurn: async () => ({
        callTool: async () => {
          await returns.promise
          return 'done'
        },
        toolStarted: vi.fn(),
        finish: vi.fn()
      })
    })
    await t.request()
    const call = t.handed[0]('image.create', {}, new AbortController().signal)
    return { t, call, returns }
  }

  it('keeps its turn when KohakuTerrarium says the turn ended', async () => {
    const { t, call, returns } = await calling()
    t.panel.ended(ID)
    t.state.busy = false
    await vi.advanceTimersByTimeAsync(RECHECK * 3)
    expect(t.canvas()).toBe(1)
    returns.open()
    await expect(call).resolves.toBe('done')
    await vi.advanceTimersByTimeAsync(RECHECK)
    expect(t.canvas()).toBe(0)
  })

  it('goes on in the same turn of MagicPot when KohakuTerrarium begins another', async () => {
    const { t, call, returns } = await calling()
    t.panel.ended(ID)
    t.panel.started(ID)
    await t.request()
    expect(t.handed).toHaveLength(1)
    returns.open()
    await call
    t.panel.ended(ID)
    expect(t.canvas()).toBe(0)
  })

  it('is not closed between the return of the call and its way to KohakuTerrarium', async () => {
    const { t, call, returns } = await calling()
    t.panel.ended(ID)
    t.state.busy = false
    returns.open()
    await call
    await t.panel.recheck(ID)
    expect(t.canvas()).toBe(1)
    await vi.advanceTimersByTimeAsync(GRACE)
    await t.panel.recheck(ID)
    expect(t.canvas()).toBe(0)
  })

  it('asks KohakuTerrarium nothing while the return of a call is on its way to it', async () => {
    const { t, call, returns } = await calling()
    t.panel.ended(ID)
    t.state.busy = false
    const asking = vi.fn(t.deps.isBusy)
    t.deps.isBusy = asking
    returns.open()
    await call
    await t.panel.recheck(ID)
    expect(asking).not.toHaveBeenCalled()
    expect(t.canvas()).toBe(1)
    await vi.advanceTimersByTimeAsync(GRACE)
    await t.panel.recheck(ID)
    expect(asking).toHaveBeenCalledTimes(1)
    expect(t.canvas()).toBe(0)
  })

  it('is still stopped by the user', async () => {
    const { t, call, returns } = await calling()
    t.panel.ended(ID)
    t.state.busy = false
    const stopping = t.panel.stop(ID)
    await vi.advanceTimersByTimeAsync(RECHECK)
    await stopping
    expect(t.canvas()).toBe(0)
    returns.open()
    await call
  })
})

describe('a missed end', () => {
  it.each([
    ['is no longer busy', false, 0],
    ['cannot be asked', new Error('gone'), 0],
    ['is still busy', true, 1]
  ])('is noticed by itself: KohakuTerrarium %s', async (_name, busy, open) => {
    const t = setup()
    await t.request()
    t.state.busy = busy
    await vi.advanceTimersByTimeAsync(RECHECK)
    expect(t.canvas()).toBe(open)
  })

  it('is assumed when KohakuTerrarium does not answer', async () => {
    const t = setup({ isBusy: () => new Promise(() => undefined) })
    await t.request()
    const asked = t.panel.recheck(ID)
    await vi.advanceTimersByTimeAsync(GRACE)
    await asked
    expect(t.canvas()).toBe(0)
  })

  it('does not close a turn in which a call began after the question', async () => {
    const answering = gate()
    const returns = gate()
    const t = setup({
      isBusy: () => answering.promise.then(() => false),
      beginTurn: async () => ({
        callTool: async () => {
          await returns.promise
          return 'done'
        },
        toolStarted: vi.fn(),
        finish: vi.fn()
      })
    })
    await t.request()
    const asked = t.panel.recheck(ID)
    const call = t.handed[0]('image.create', {}, new AbortController().signal)
    answering.open()
    await asked
    expect(t.canvas()).toBe(1)
    returns.open()
    await call
  })

  it('does not close a turn that began after the question', async () => {
    const answering = gate()
    const t = setup({ isBusy: () => answering.promise.then(() => false) })
    await t.request()
    const asked = t.panel.recheck(ID)
    t.panel.ended(ID)
    await t.request()
    answering.open()
    await asked
    expect(t.canvas()).toBe(1)
  })
})

describe('stop', () => {
  it('closes the canvas before KohakuTerrarium hears of it', async () => {
    let atInterrupt = -1
    const t = setup({
      interrupt: async () => {
        atInterrupt = t.canvas()
      }
    })
    await t.request()
    void t.panel.stop(ID)
    expect(t.canvas()).toBe(0)
    await tick()
    expect(atInterrupt).toBe(0)
  })

  // KohakuTerrarium answers at once what waits behind a stop, and may ask its model before the
  // word that the stopped turn ended has come.
  it.each([true, false])(
    'holds a request (with tools: %s) until the stopped turn has ended, then lets it out',
    async (hasTools) => {
      const t = setup()
      await t.request()
      t.panel.started(ID)
      const stopped = t.panel.stop(ID)
      let out = false
      const asked = t.request(hasTools).then(() => (out = true))
      await vi.advanceTimersByTimeAsync(GRACE - 100)
      expect(out).toBe(false)
      expect(t.canvas()).toBe(0)
      t.panel.ended(ID)
      await vi.advanceTimersByTimeAsync(GRACE)
      await Promise.all([asked, stopped])
      expect(t.log).not.toContain('cut')
      expect(t.canvas()).toBe(hasTools ? 1 : 0)
    }
  )

  it('gives the stopped turn neither a request nor the canvas when it goes on all the same', async () => {
    const t = setup()
    await t.request()
    t.panel.started(ID)
    const begun = t.log.filter((step) => step === 'begin').length
    void t.panel.stop(ID)
    await Promise.all([refusedAfterGrace(t.request()), refusedAfterGrace(t.request(false))])
    expect(t.log.filter((step) => step === 'begin')).toHaveLength(begun)
    expect(t.log).toContain('cut')
    expect(t.canvas()).toBe(0)
  })

  it('holds no request that was given up', async () => {
    const t = setup()
    await t.request()
    void t.panel.stop(ID)
    const gone = new AbortController()
    let settled = false
    const asked = t.request(true, gone.signal).catch(() => (settled = true))
    await vi.advanceTimersByTimeAsync(100)
    expect(settled).toBe(false)
    gone.abort()
    await vi.advanceTimersByTimeAsync(50)
    expect(settled).toBe(true)
    await asked
  })

  it('takes two clicks on stop and a message at once', async () => {
    const t = setup()
    await t.request()
    t.panel.started(ID)
    void t.panel.stop(ID)
    void t.panel.stop(ID)
    t.panel.expected(ID)
    const asked = t.request()
    await vi.advanceTimersByTimeAsync(100)
    t.panel.ended(ID)
    await vi.advanceTimersByTimeAsync(GRACE)
    await asked
    expect(t.log.filter((step) => step === 'interrupt')).toHaveLength(1)
    expect(t.log).not.toContain('cut')
    expect(t.canvas()).toBe(1)
  })

  it('cuts the model when KohakuTerrarium goes on, and lets go once it is idle', async () => {
    const t = setup({ interrupt: () => new Promise(() => undefined) })
    await t.request()
    const stopped = t.panel.stop(ID)
    await vi.advanceTimersByTimeAsync(GRACE - 1)
    expect(t.log).not.toContain('cut')
    await vi.advanceTimersByTimeAsync(1)
    await stopped
    expect(t.log.filter((step) => step === 'cut')).toHaveLength(1)
    await refusedAfterGrace(t.request())
    t.state.busy = false
    await vi.advanceTimersByTimeAsync(RECHECK)
    await expect(t.request()).resolves.toBeUndefined()
  })

  it('works while the turn is still opening', async () => {
    const checking = gate()
    const t = setup({ checkGate: () => checking.promise })
    const refused = expect(t.request()).rejects.toThrow('stopped')
    void t.panel.stop(ID)
    checking.open()
    await refused
    expect(t.turns).toHaveLength(0)
    expect(t.canvas()).toBe(0)
  })

  it('without a turn holds nothing back', async () => {
    const t = setup()
    await t.panel.stop(ID)
    await tick()
    expect(t.log).toEqual(['interrupt'])
    await expect(t.request()).resolves.toBeUndefined()
  })

  it('lets the stopped turn ask for nothing, not even to shorten the conversation', async () => {
    const t = setup()
    await t.request()
    t.panel.started(ID)
    void t.panel.stop(ID)
    const routed = t.log.filter((step) => step === 'route').length
    await refusedAfterGrace(t.request(false))
    expect(t.log.filter((step) => step === 'route')).toHaveLength(routed)
    t.panel.ended(ID)
    await t.request(false)
  })

  it('holds as long as KohakuTerrarium does not say that the turn is over', async () => {
    const t = setup()
    await t.request()
    t.panel.started(ID)
    t.state.busy = new Error('no answer')
    void t.panel.stop(ID)
    await vi.advanceTimersByTimeAsync(GRACE + 10 * (RECHECK + GRACE))
    await refusedAfterGrace(t.request())
    expect(t.canvas()).toBe(0)
    t.state.busy = false
    await vi.advanceTimersByTimeAsync(RECHECK + GRACE)
    await t.request()
    expect(t.canvas()).toBe(1)
  })

  it('is not undone by the late news that the stopped turn began', async () => {
    const t = setup()
    await t.request()
    void t.panel.stop(ID)
    t.panel.started(ID)
    await tick()
    await refusedAfterGrace(t.request())
    expect(t.canvas()).toBe(0)
    // The next turn begins as always.
    t.panel.ended(ID)
    t.panel.started(ID)
    await tick()
    expect(t.canvas()).toBe(1)
  })

  it('also stops a turn that was asked for and that nobody has heard of yet', async () => {
    const t = setup()
    t.panel.expected(ID)
    void t.panel.stop(ID)
    await refusedAfterGrace(t.request())
    t.panel.started(ID)
    await tick()
    expect(t.turns).toHaveLength(0)
    expect(t.canvas()).toBe(0)
    t.panel.ended(ID)
    await expect(t.request()).resolves.toBeUndefined()
  })

  it('expects nothing more once a turn has ended', async () => {
    const t = setup()
    t.panel.expected(ID)
    t.panel.ended(ID)
    await t.panel.stop(ID)
    await expect(t.request()).resolves.toBeUndefined()
  })

  it('lets go of a turn that was asked for and never came', async () => {
    const t = setup()
    t.panel.expected(ID)
    t.state.busy = false
    const stopped = t.panel.stop(ID)
    await vi.advanceTimersByTimeAsync(GRACE)
    await stopped
    expect(t.log).not.toContain('cut')
    await expect(t.request()).resolves.toBeUndefined()
  })

  it('refuses a request to shorten that nobody waits for', async () => {
    const t = setup()
    const gone = new AbortController()
    gone.abort()
    await expect(t.request(false, gone.signal)).rejects.toThrow('cancelled')
    expect(t.log).toEqual([])
  })

  it('can come from the turn itself', async () => {
    const t = setup()
    await t.request()
    t.turns[0]!.stop(new Error('denied by the user'))
    await tick()
    expect(t.canvas()).toBe(0)
    expect(t.log.filter((step) => step === 'interrupt')).toHaveLength(1)
  })

  it('that comes late from a finished turn leaves the next one alone', async () => {
    const t = setup()
    await t.request()
    t.panel.ended(ID)
    await t.request()
    t.turns[0]!.stop(new Error('late'))
    await tick()
    expect(t.log).not.toContain('interrupt')
    expect(t.canvas()).toBe(1)
    await expect(t.request()).resolves.toBeUndefined()
  })
})

it('keeps conversations apart', async () => {
  const t = setup()
  await t.request()
  await t.panel.admit('general_2', { hasTools: true, signal: new AbortController().signal })
  expect(t.canvas()).toBe(2)
  void t.panel.stop('general_2')
  expect(t.canvas()).toBe(1)
  await expect(t.request()).resolves.toBeUndefined()
})

it('ends every turn on closing, and begins none after', async () => {
  const t = setup()
  await t.request()
  await t.panel.close()
  expect(t.canvas()).toBe(0)
  expect(t.log.at(-1)).toBe('cut')
  t.panel.started(ID)
  await expect(t.request()).rejects.toThrow('closed')
  await expect(t.request(false)).rejects.toThrow('closed')
  await tick()
  expect(t.turns).toHaveLength(1)
  expect(vi.getTimerCount()).toBe(0)
})

describe('an agent that is not the one of MagicPot', () => {
  const other = () => setup({ mayUseCanvas: () => false })

  it('gets a model and nothing of MagicPot', async () => {
    const t = other()
    t.panel.expected(ID)
    await t.request()
    t.panel.started(ID)
    t.panel.toolStarted(ID, 'j')
    await t.request()
    expect(t.log).toEqual(['route', 'route'])
    expect(t.canvas()).toBe(0)
  })

  it('is held back after a stop until KohakuTerrarium lets go of its turn', async () => {
    const t = other()
    // Its turn may have been begun by another agent: nothing was sent from here.
    t.panel.started(ID)
    const stopped = t.panel.stop(ID)
    let out = false
    const asked = t.request().then(() => (out = true))
    await vi.advanceTimersByTimeAsync(300)
    expect(out).toBe(false)
    expect(t.log).toEqual(['interrupt'])
    t.state.busy = false
    await vi.advanceTimersByTimeAsync(GRACE)
    await Promise.all([asked, stopped])
    expect(t.log).toEqual(['interrupt', 'route'])
  })

  it('leaves nothing held back when it is stopped while it rests', async () => {
    const t = other()
    t.panel.started(ID)
    t.panel.ended(ID)
    await t.panel.stop(ID)
    await t.request()
    expect(t.log).toEqual(['interrupt', 'route'])
  })
})

describe('a request under this name that may be another agent’s', () => {
  it('opens no turn, and is not stopped from going out', async () => {
    const t = setup({ isSomeoneElses: async () => true })
    await t.request()
    expect(t.log).toEqual(['gate'])
    expect(t.canvas()).toBe(0)
  })

  it('does not count for what KohakuTerrarium says has begun', async () => {
    const t = setup({ isSomeoneElses: async () => true })
    t.panel.started(ID)
    await tick()
    expect(t.canvas()).toBe(1)
  })

  it('is stopped by a stop that comes while it is looked at', async () => {
    const looking = gate()
    const t = setup({
      isSomeoneElses: async () => {
        await looking.promise
        return false
      }
    })
    const refused = expect(t.request()).rejects.toThrow('stopped')
    await tick()
    void t.panel.stop(ID)
    looking.open()
    await refused
    expect(t.canvas()).toBe(0)
  })
})

describe('after a canvas call that acts has failed', () => {
  const why = new Error('the provider answered 500, it may have been submitted')
  const interrupts = (log: string[]) => log.filter((line) => line === 'interrupt').length

  /** A turn with a canvas call that is still running. */
  const running = async () => {
    const returns = gate()
    const locks: KtPanelLock[] = []
    const t = setup({
      beginTurn: async (_id, _stop, lock) => {
        locks.push(lock)
        return {
          callTool: async () => {
            await returns.promise
            return 'done'
          },
          toolStarted: vi.fn(),
          finish: vi.fn()
        }
      }
    })
    await t.request()
    const call = t.handed[0]('image.create', {}, new AbortController().signal)
    return { t, call, returns, lock: locks[0], locks }
  }

  it('stops the turn once KohakuTerrarium has told why the tool ended', async () => {
    const { t, lock } = await running()
    lock.failed(why)
    expect(lock.held()).toBe(true)
    await tick()
    expect(interrupts(t.log)).toBe(0)
    t.panel.toolHeard(ID, 'another tool ended')
    await tick()
    expect(interrupts(t.log)).toBe(0)
    t.panel.toolHeard(ID, `mcp_call: ${why.message}`)
    await tick()
    expect(interrupts(t.log)).toBe(1)
  })

  it('stops it all the same when KohakuTerrarium tells nothing', async () => {
    const { t, lock } = await running()
    lock.failed(why)
    await vi.advanceTimersByTimeAsync(499)
    expect(interrupts(t.log)).toBe(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(interrupts(t.log)).toBe(1)
  })

  it('lets no model request out until it has been stopped', async () => {
    const { t, lock } = await running()
    lock.failed(why)
    const asked = t.request()
    let answered = false
    void asked.then(
      () => (answered = true),
      () => (answered = true)
    )
    await vi.advanceTimersByTimeAsync(400)
    expect(answered).toBe(false)
    await refusedAfterGrace(asked).catch(() => undefined)
  })

  it('does not interrupt a call that was moved to the background', async () => {
    const { t, lock } = await running()
    t.panel.promoted(ID)
    lock.failed(why)
    await vi.advanceTimersByTimeAsync(GRACE)
    expect(interrupts(t.log)).toBe(0)
    expect(lock.held()).toBe(true)
    await t.request()
    expect(t.canvas()).toBe(1)
  })

  it('does not interrupt again what the user has stopped meanwhile', async () => {
    const { t, lock } = await running()
    lock.failed(why)
    const stopping = t.panel.stop(ID)
    await vi.advanceTimersByTimeAsync(RECHECK)
    await stopping
    expect(interrupts(t.log)).toBe(1)
  })

  it('gives no reason of its own where the user stopped while the reason was on its way', async () => {
    const codes: Array<string | undefined> = []
    const locks: KtPanelLock[] = []
    const returns = gate()
    const t = setup({
      interrupt: async (_id, code) => void codes.push(code),
      beginTurn: async (_id, _stop, lock) => {
        locks.push(lock)
        return {
          callTool: async () => {
            await returns.promise
            return 'done'
          },
          toolStarted: vi.fn(),
          finish: vi.fn()
        }
      }
    })
    // Idle at once, so the stop of the user is over before the reason has been waited for.
    t.state.busy = false
    await t.request()
    const call = t.handed[0]('image.create', {}, new AbortController().signal)
    locks[0].failed(why)
    const stopping = t.panel.stop(ID)
    await vi.advanceTimersByTimeAsync(RECHECK)
    await stopping
    expect(codes).toEqual([undefined])
    returns.open()
    await call
  })

  it('is unlocked only by a message that arrived after the failure', async () => {
    const { t, lock } = await running()
    const before = t.panel.mark()
    lock.failed(why)
    t.panel.userSpoke(ID, before)
    expect(lock.held()).toBe(true)
    t.panel.userSpoke(ID, t.panel.mark())
    expect(lock.held()).toBe(false)
  })

  it('stays locked through the end of the turn and into the next', async () => {
    const { t, lock, call, returns, locks } = await running()
    t.panel.promoted(ID)
    lock.failed(why)
    returns.open()
    await call
    await vi.advanceTimersByTimeAsync(GRACE)
    t.panel.ended(ID)
    t.panel.expected(ID)
    t.panel.started(ID)
    await t.request()
    expect(locks).toHaveLength(2)
    expect(locks[1].held()).toBe(true)
  })

  it('locks each conversation by itself', async () => {
    const { t, lock } = await running()
    lock.failed(why)
    t.panel.userSpoke('general_2', t.panel.mark())
    expect(lock.held()).toBe(true)
    await vi.advanceTimersByTimeAsync(GRACE)
  })
})

describe('why MagicPot stops a turn', () => {
  const coded = async (acting = false) => {
    const codes: Array<string | undefined> = []
    const stops: Array<(reason: Error) => void> = []
    const t = setup({
      interrupt: async (_id, code) => void codes.push(code),
      beginTurn: async (_id, stop) => {
        stops.push(stop)
        return {
          callTool: vi.fn(),
          toolStarted: vi.fn(),
          finish: vi.fn(),
          acting: () => acting
        }
      }
    })
    t.state.busy = false
    await t.request()
    const settled = () => vi.advanceTimersByTimeAsync(RECHECK)
    return { t, codes, stops, settled }
  }

  it.each([
    ['lost-watch', false, 'lost-watch'],
    ['lost-watch', true, 'lost-watch-running'],
    ['agent-changed', true, 'agent-changed-running'],
    ['project-closed', true, 'project-closed-running'],
    ['tool-limit', true, 'tool-limit'],
    ['denied', true, 'denied'],
    [undefined, true, undefined]
  ] as const)('passes %s with a call that acts %s on as %s', async (code, acting, told) => {
    const { t, codes, settled } = await coded(acting)
    void t.panel.stop(ID, code)
    await settled()
    expect(codes).toEqual([told])
  })

  it('takes the reason that the turn itself gives', async () => {
    const { codes, stops, settled } = await coded()
    stops[0](Object.assign(new Error('gone'), { ktFailure: 'project-closed' }))
    await settled()
    expect(codes).toEqual(['project-closed'])
  })

  it('says so where it could not begin the turn', async () => {
    const codes: Array<string | undefined> = []
    const t = setup({
      interrupt: async (_id, code) => void codes.push(code),
      checkGate: async () => {
        throw new Error('no gate')
      }
    })
    t.state.busy = false
    t.panel.started(ID)
    await vi.advanceTimersByTimeAsync(RECHECK)
    expect(codes).toEqual(['not-started'])
  })

  it('keeps no reason for a later stop', async () => {
    const { t, codes, settled } = await coded()
    void t.panel.stop(ID)
    void t.panel.stop(ID, 'lost-watch')
    await settled()
    await t.request()
    void t.panel.stop(ID)
    await settled()
    expect(codes).toEqual([undefined, undefined])
  })

  const cutting = async () => {
    const codes: Array<string | undefined> = []
    const t = setup({
      interrupt: async (_id, code) => void codes.push(code),
      openCanvas: (_id, _callTool, cutOffSaid) => () => {
        cutOffSaid(new AbortController().signal)
      },
      beginTurn: async () => ({
        callTool: vi.fn(),
        toolStarted: vi.fn(),
        finish: vi.fn(),
        cutOffSaid: () => 'THE-CALL-WAS-CUT'
      })
    })
    t.state.busy = false
    await t.request()
    return { t, codes }
  }

  it('interrupts once KohakuTerrarium has heard what a cut-off call was told', async () => {
    const { t, codes } = await cutting()
    void t.panel.stop(ID, 'lost-watch')
    await vi.advanceTimersByTimeAsync(400)
    t.panel.toolHeard(ID, 'another tool ended')
    await vi.advanceTimersByTimeAsync(0)
    expect(codes).toEqual([])
    t.panel.toolHeard(ID, 'error: THE-CALL-WAS-CUT (mcp)')
    await vi.advanceTimersByTimeAsync(0)
    expect(codes).toEqual(['lost-watch'])
  })

  it('does not wait for that for long', async () => {
    const { t, codes } = await cutting()
    void t.panel.stop(ID, 'lost-watch')
    await vi.advanceTimersByTimeAsync(500)
    expect(codes).toEqual(['lost-watch'])
  })

  it('waits for that where the user stops too, and gives no reason', async () => {
    const { t, codes } = await cutting()
    void t.panel.stop(ID)
    await vi.advanceTimersByTimeAsync(400)
    expect(codes).toEqual([])
    t.panel.toolHeard(ID, 'error: THE-CALL-WAS-CUT (mcp)')
    await vi.advanceTimersByTimeAsync(0)
    expect(codes).toEqual([undefined])
  })

  it('does not wait for long for the stop of the user either', async () => {
    const { t, codes } = await cutting()
    void t.panel.stop(ID)
    await vi.advanceTimersByTimeAsync(499)
    expect(codes).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(codes).toEqual([undefined])
  })

  it('does not wait at all where no canvas call is cut off', async () => {
    const codes: Array<string | undefined> = []
    const t = setup({ interrupt: async (_id, code) => void codes.push(code) })
    t.state.busy = false
    await t.request()
    void t.panel.stop(ID)
    await vi.advanceTimersByTimeAsync(0)
    expect(codes).toEqual([undefined])
  })
})

describe('cancelling one canvas call', () => {
  const cancelling = async () => {
    const codes: Array<string | undefined> = []
    let cutOffSaid!: (signal: AbortSignal) => string | undefined
    const t = setup({
      interrupt: async (_id, code) => void codes.push(code),
      openCanvas: (_id, _callTool, said) => {
        cutOffSaid = said
        return () => undefined
      },
      cancelCanvasCall: (_id, job) => {
        if (!job.startsWith('job_')) return undefined
        const controller = new AbortController()
        controller.abort({ ktCancelled: true })
        return cutOffSaid(controller.signal)
      },
      beginTurn: async () => ({
        callTool: vi.fn(),
        toolStarted: vi.fn(),
        finish: vi.fn(),
        cutOffSaid: () => 'CANCELLED-BY-THE-USER'
      })
    })
    t.state.busy = false
    await t.request()
    return { t, codes }
  }

  it('says that there is none where the canvas has none', async () => {
    const { t } = await cancelling()
    expect(t.panel.cancelCall(ID, 'read_1')).toBeUndefined()
  })

  it('is over once KohakuTerrarium has heard it, for each of two at once', async () => {
    const { t } = await cancelling()
    const over: string[] = []
    void t.panel.cancelCall(ID, 'job_1')!.then(() => over.push('first'))
    void t.panel.cancelCall(ID, 'job_2')!.then(() => over.push('second'))
    await vi.advanceTimersByTimeAsync(100)
    expect(over).toEqual([])
    t.panel.toolHeard(ID, 'error: CANCELLED-BY-THE-USER')
    await vi.advanceTimersByTimeAsync(0)
    expect(over).toEqual(['first', 'second'])
  })

  it('is over after a short while where nothing is heard', async () => {
    const { t } = await cancelling()
    let over = false
    void t.panel.cancelCall(ID, 'job_1')!.then(() => (over = true))
    await vi.advanceTimersByTimeAsync(499)
    expect(over).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(over).toBe(true)
  })

  it('does not make a later stop wait for what was cancelled, nor stops the turn itself', async () => {
    const { t, codes } = await cancelling()
    await Promise.all([t.panel.cancelCall(ID, 'job_1'), vi.advanceTimersByTimeAsync(500)])
    expect(codes).toEqual([])
    void t.panel.stop(ID)
    await vi.advanceTimersByTimeAsync(0)
    expect(codes).toEqual([undefined])
  })
})
