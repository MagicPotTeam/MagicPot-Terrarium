import type { KtCanvasCall } from './ktCanvasServer'
import type { KtPanelOutsideStop, KtPanelStopCode } from './ktPanelStops'
import type { KtPanelTurn } from './ktPanelGateway'

const DEFAULT_STOP_GRACE_MS = 1000
/** How long KohakuTerrarium is given to hear a failed call before its turn is interrupted. */
const HEARD_MS = 500
const DEFAULT_RECHECK_MS = 5000
const STOP_POLL_MS = 100
/** How often a request that came after a stop looks whether the stopped turn has ended. */
const HELD_POLL_MS = 20
const CLOSED_ERROR = 'The KohakuTerrarium panel is closed.'
const STOPPED_ERROR = 'This turn was stopped.'
const GONE_ERROR = 'The model request was cancelled.'

export type KtPanelTurnsDeps = {
  /**
   * False for an agent that is not MagicPot's own. It gets a model and can be stopped, and nothing
   * else: no turn of MagicPot, no canvas. True when not given.
   */
  mayUseCanvas?(conversationId: string): boolean
  /**
   * True when a request under this conversation's name cannot be its own: others are in its
   * session and it is at rest. Another agent can name it as its model before it is given its own.
   */
  isSomeoneElses?(conversationId: string): Promise<boolean>
  /** Throws unless the plugin that asks the user is there and switched on. */
  checkGate(conversationId: string): Promise<void>
  /** Throws when no model can be used. */
  setModelRoute(conversationId: string): Promise<void>
  beginTurn(
    conversationId: string,
    stop: (reason: Error) => void,
    lock: KtPanelLock
  ): Promise<KtPanelTurn>
  /** Lets KohakuTerrarium use the canvas until the returned function is called. */
  openCanvas(
    conversationId: string,
    callTool: KtCanvasCall,
    cutOffSaid: (callSignal: AbortSignal) => string | undefined
  ): () => void
  /** `code` says why, where MagicPot interrupts and not the user. */
  interrupt(conversationId: string, code?: KtPanelStopCode): Promise<void>
  /** Cancels one canvas call, by KohakuTerrarium's id. See `KtCanvasServer.cancelCall`. */
  cancelCanvasCall(conversationId: string, job: string): string | undefined
  /** Cuts the running model requests. Later ones must still ask `admit`. */
  cutModel(conversationId: string): void
  isBusy(conversationId: string): Promise<boolean>
  stopGraceMs?: number
  recheckMs?: number
}

export type KtPanelTurns = {
  /** A model request waits for this. It rejects when the request must not go out. */
  admit(conversationId: string, info: { hasTools: boolean; signal: AbortSignal }): Promise<void>
  /** Something that starts a turn is on its way to KohakuTerrarium. */
  expected(conversationId: string): void
  started(conversationId: string): void
  ended(conversationId: string): void
  toolStarted(conversationId: string, jobId: string): void
  /** KohakuTerrarium has moved what runs to the background: it does not wait for it. */
  promoted(conversationId: string): void
  /** KohakuTerrarium has told the page that a tool ended, with this text. */
  toolHeard(conversationId: string, said: unknown): void
  /**
   * Cancels the canvas call with this id, if there is one: undefined where there is none. Else
   * resolves once KohakuTerrarium has heard what it was told, or not much later.
   */
  cancelCall(conversationId: string, job: string): Promise<void> | undefined
  /** Taken when a message of the user arrives, for `userSpoke`. */
  mark(): number
  /**
   * The user has written something new: what had failed when it arrived locks nothing any more.
   * A message that was on its way before a failure does not answer it.
   */
  userSpoke(conversationId: string, mark: number): void
  /** For when the end of a turn may have been missed. */
  recheck(conversationId: string): Promise<void>
  /** Without `code` it is the user's stop. */
  stop(conversationId: string, code?: KtPanelStopCode): Promise<void>
  close(): Promise<void>
}

type Opening = {
  done: Promise<void>
  cancelled: boolean
  jobs: Set<string>
  /** Begun by a model request alone, not by word that the turn began. */
  asked: boolean
  /** The request turned out to be another agent's. */
  notOurs?: boolean
}
/**
 * After a call that acts has failed, none runs until the user has written again: the model may
 * say why it failed, but it may not try again on its own, and pay again.
 */
export type KtPanelLock = {
  held(): boolean
  /** A call has failed, with what KohakuTerrarium is told of it. */
  failed(reason: Error): void
}

type Open = {
  turn: KtPanelTurn
  /** True while a canvas call of this turn has not returned. */
  calling(): boolean
  /** KohakuTerrarium has moved the calls that run now to the background: it does not wait. */
  moved(): void
  /** True also for a moment after it: its result may not have reached KohakuTerrarium yet. */
  delivering(): boolean
  /** What the calls that closing has cut off were told, for KohakuTerrarium to hear. */
  cutOff: string[]
  jobs: Set<string>
  closeCanvas(): void
  timer: ReturnType<typeof setInterval>
}
type Conversation = {
  opening?: Opening
  open?: Open
  /** Something that starts a turn was sent, and no turn has ended or been stopped since. */
  expected: boolean
  /** KohakuTerrarium has said that the turn began. */
  begun: boolean
  /** The turn was stopped, and KohakuTerrarium has not ended it yet. */
  stopped: boolean
  stopping?: Promise<void>
  /** The number of the last failure that the user has not written after. */
  failure?: number
}

const OUTSIDE: readonly string[] = ['agent-changed', 'lost-watch', 'project-closed']
const isOutside = (code: KtPanelStopCode): code is KtPanelOutsideStop => OUTSIDE.includes(code)

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * When the canvas may be used. KohakuTerrarium runs the turns of its own panel by itself, also ones
 * nobody asked for, and says only afterwards that one has begun. So a turn is opened by its first
 * model request: that request waits here, and without an answer of the model no tool can run.
 *
 * What is not certain ends the permission. If a turn goes on after all, its next model request
 * opens it again.
 */
export function createKtPanelTurns(deps: KtPanelTurnsDeps): KtPanelTurns {
  const stopGraceMs = deps.stopGraceMs ?? DEFAULT_STOP_GRACE_MS
  const recheckMs = deps.recheckMs ?? DEFAULT_RECHECK_MS
  const conversations = new Map<string, Conversation>()
  let closed = false
  let failures = 0

  const own = (id: string): boolean => deps.mayUseCanvas?.(id) !== false

  const get = (id: string): Conversation => {
    let conversation = conversations.get(id)
    if (conversation === undefined) {
      conversation = { expected: false, begun: false, stopped: false }
      conversations.set(id, conversation)
    }
    return conversation
  }

  const closeTurn = (conversation: Conversation): void => {
    const { open, opening } = conversation
    conversation.open = undefined
    if (opening !== undefined) opening.cancelled = true
    if (open === undefined) return
    clearInterval(open.timer)
    try {
      open.closeCanvas()
    } finally {
      open.turn.finish()
    }
  }

  /** Undefined when KohakuTerrarium does not say. */
  const askBusy = async (id: string): Promise<boolean | undefined> => {
    try {
      return await Promise.race([deps.isBusy(id), sleep(stopGraceMs).then(() => undefined)])
    } catch {
      return undefined
    }
  }

  const openTurn = async (
    id: string,
    conversation: Conversation,
    opening: Opening
  ): Promise<void> => {
    const cancelled = (): boolean => closed || conversation.stopped || opening.cancelled
    await deps.checkGate(id)
    if (cancelled()) return
    // Inside the opening, so that a stop meanwhile is not lost.
    if (opening.asked && (await deps.isSomeoneElses?.(id)) === true && opening.asked) {
      opening.notOurs = true
      return
    }
    if (cancelled()) return
    await deps.setModelRoute(id)
    if (cancelled()) return
    let finished = false
    const flights = new Set<{ moved: boolean }>()
    let returnedAt = 0
    const begun = await deps.beginTurn(
      id,
      (reason) => {
        const { ktFailure } = reason as Error & { ktFailure?: KtPanelStopCode }
        if (!finished) void stop(id, ktFailure)
      },
      {
        held: () => conversation.failure !== undefined,
        failed: (reason) => {
          conversation.failure = ++failures
          // KohakuTerrarium does not wait for a call it has moved to the background: its result
          // reaches the model by itself, and an interrupt would cut off the reply to the user.
          if (finished || conversation.stopped || [...flights].some((flight) => flight.moved))
            return
          void stopWhenHeard(id, conversation, reason)
        }
      }
    )
    const turn: KtPanelTurn = {
      callTool: async (name, args, signal) => {
        const flight = { moved: false }
        flights.add(flight)
        try {
          return await begun.callTool(name, args, signal)
        } finally {
          flights.delete(flight)
          returnedAt = Date.now()
        }
      },
      toolStarted: (jobId) => begun.toolStarted(jobId),
      acting: () => begun.acting?.() === true,
      finish: () => {
        finished = true
        begun.finish()
      }
    }
    if (cancelled()) {
      turn.finish()
      return
    }
    const cutOff: string[] = []
    let closeCanvas: () => void
    try {
      closeCanvas = deps.openCanvas(id, turn.callTool, (callSignal) => {
        const said = begun.cutOffSaid?.(callSignal)
        // Only what closing cuts off is waited for when the turn is stopped.
        const { ktCancelled } = (callSignal.reason ?? {}) as { ktCancelled?: boolean }
        if (said !== undefined && ktCancelled !== true) cutOff.push(said.slice(0, 60))
        return said
      })
    } catch (error) {
      turn.finish()
      throw error
    }
    const timer = setInterval(() => void recheck(id), recheckMs)
    conversation.open = {
      turn,
      calling: () => flights.size > 0,
      cutOff,
      moved: () => flights.forEach((flight) => (flight.moved = true)),
      delivering: () => flights.size > 0 || Date.now() - returnedAt < stopGraceMs,
      jobs: opening.jobs,
      closeCanvas,
      timer
    }
    for (const jobId of [...opening.jobs]) turn.toolStarted(jobId)
  }

  const beginOpening = (id: string, conversation: Conversation, asked: boolean): Opening => {
    const opening: Opening = { done: Promise.resolve(), cancelled: false, jobs: new Set(), asked }
    conversation.opening = opening
    opening.done = openTurn(id, conversation, opening).finally(() => {
      if (conversation.opening === opening) conversation.opening = undefined
    })
    opening.done.catch(() => undefined)
    return opening
  }

  /** `signal` comes with a model request. */
  const ensureOpen = async (
    id: string,
    conversation: Conversation,
    signal?: AbortSignal
  ): Promise<void> => {
    for (;;) {
      if (closed) throw new Error(CLOSED_ERROR)
      if (conversation.stopped) throw new Error(STOPPED_ERROR)
      if (signal?.aborted) throw new Error(GONE_ERROR)
      if (conversation.open !== undefined) return
      // The late end of the turn before may have cancelled this one while it was opening. Whoever
      // still waits then opens it again.
      const opening = conversation.opening ?? beginOpening(id, conversation, signal !== undefined)
      // What KohakuTerrarium says about this agent's own turn needs no second look.
      if (signal === undefined) opening.asked = false
      await opening.done
      if (opening.notOurs === true && signal !== undefined) return
    }
  }

  /**
   * A request that comes while a stop is not over may already be the first of the next turn:
   * KohakuTerrarium answers at once what waits behind a stop, and word that the stopped turn ended
   * can come after that request. So it waits for that word, as long as a stopped turn is given to
   * end. The stopped turn itself has its requests cancelled by KohakuTerrarium, which ends the
   * wait; one that KohakuTerrarium did not stop never ends, so its request is refused.
   */
  const held = async (conversation: Conversation, signal: AbortSignal): Promise<void> => {
    const step = Math.min(HELD_POLL_MS, stopGraceMs)
    for (let waited = 0; waited < stopGraceMs; waited += step) {
      if (!conversation.stopped || closed || signal.aborted) return
      await sleep(step)
    }
  }

  const admit: KtPanelTurns['admit'] = async (id, { hasTools, signal }) => {
    const conversation = get(id)
    if (conversation.stopped) await held(conversation, signal)
    if (closed) throw new Error(CLOSED_ERROR)
    if (hasTools && own(id)) return ensureOpen(id, conversation, signal)
    // KohakuTerrarium shortens a conversation with a request that offers no tools. That opens no
    // turn, and neither does another agent, but what was stopped may not ask either.
    if (conversation.stopped) throw new Error(STOPPED_ERROR)
    if (signal.aborted) throw new Error(GONE_ERROR)
    await deps.setModelRoute(id)
  }

  const expected: KtPanelTurns['expected'] = (id) => {
    get(id).expected = true
  }

  const started: KtPanelTurns['started'] = (id) => {
    if (closed) return
    const conversation = get(id)
    // The stop was faster than the news that the stopped turn began.
    const late = conversation.stopped && !conversation.begun
    conversation.begun = true
    if (late) return
    conversation.stopped = false
    if (!own(id)) return
    // Its model request may already have passed as one of the turn before.
    ensureOpen(id, conversation).catch(() => {
      if (closed || conversation.stopped) return
      void stop(id, 'not-started')
    })
  }

  const ended: KtPanelTurns['ended'] = (id) => {
    const conversation = conversations.get(id)
    if (conversation === undefined) return
    conversation.expected = false
    conversation.begun = false
    conversation.stopped = false
    // A message of the user moves a running canvas call to the background, so KohakuTerrarium
    // can be done while the call is not. Closing now would cut it off; `recheck` closes later.
    if (conversation.open?.calling()) return
    closeTurn(conversation)
  }

  const toolStarted: KtPanelTurns['toolStarted'] = (id, jobId) => {
    const conversation = conversations.get(id)
    const jobs = conversation?.open?.jobs ?? conversation?.opening?.jobs
    if (jobs === undefined || jobs.has(jobId)) return
    jobs.add(jobId)
    conversation?.open?.turn.toolStarted(jobId)
  }

  const recheck: KtPanelTurns['recheck'] = async (id) => {
    const conversation = conversations.get(id)
    const open = conversation?.open
    if (conversation === undefined || open === undefined || open.delivering()) return
    const busy = await askBusy(id)
    // Another turn may have begun since the question, and another call of this one.
    if (busy !== true && conversation.open === open && !open.delivering()) closeTurn(conversation)
  }

  /** After a stop: until KohakuTerrarium says that it has let go of the turn. */
  const releaseWhenIdle = async (id: string, conversation: Conversation): Promise<void> => {
    while (conversation.stopped && !closed) {
      await sleep(recheckMs)
      if ((await askBusy(id)) === false) conversation.stopped = false
    }
  }

  const stopTurn = async (
    id: string,
    conversation: Conversation,
    code: KtPanelStopCode | undefined
  ): Promise<void> => {
    // Asked before the canvas closes, which cuts the calls off.
    const open = conversation.open
    const why =
      code !== undefined && isOutside(code) && open?.turn.acting?.() === true
        ? (`${code}-running` as const)
        : code
    // Without a turn there is nothing to hold back, and nothing that would release it again.
    conversation.stopped =
      conversation.expected ||
      conversation.open !== undefined ||
      conversation.opening !== undefined ||
      // Another agent has no turn here; what KohakuTerrarium says is all there is.
      (!own(id) && conversation.begun)
    const wasRunning = conversation.stopped
    conversation.expected = false
    closeTurn(conversation)
    // Interrupted at once, KohakuTerrarium records that the user stopped the calls that were cut
    // off, and not what they were told.
    const heard =
      open !== undefined && open.cutOff.length > 0 ? hear(id, open.cutOff) : Promise.resolve()
    void heard.then(() => deps.interrupt(id, why)).catch(() => undefined)
    if (!wasRunning) return
    for (let waited = 0; waited < stopGraceMs; waited += STOP_POLL_MS) {
      await sleep(Math.min(STOP_POLL_MS, stopGraceMs))
      if (!conversation.stopped || closed) return
      if ((await askBusy(id)) === false) {
        conversation.stopped = false
        return
      }
    }
    if (!conversation.stopped || closed) return
    deps.cutModel(id)
    void releaseWhenIdle(id, conversation)
  }

  function stop(id: string, code?: KtPanelStopCode): Promise<void> {
    if (closed) return Promise.resolve()
    const conversation = get(id)
    conversation.stopping ??= stopTurn(id, conversation, code).finally(() => {
      conversation.stopping = undefined
    })
    return conversation.stopping
  }

  const close: KtPanelTurns['close'] = async () => {
    if (closed) return
    closed = true
    for (const [id, conversation] of conversations) {
      const running = conversation.open !== undefined || conversation.opening !== undefined
      closeTurn(conversation)
      if (running || conversation.stopped) deps.cutModel(id)
    }
  }

  /**
   * Stops the turn of a failed call, once KohakuTerrarium has heard why it failed: stopped before
   * that, it records only that the user interrupted it. No model request passes meanwhile.
   */
  const waiting = new Map<string, Set<{ said: readonly string[]; heard(): void }>>()
  /** Until KohakuTerrarium tells that a tool ended with one of these, or not much longer. */
  const hear = (id: string, said: readonly string[]): Promise<void> =>
    new Promise<void>((resolve) => {
      const waits = waiting.get(id) ?? new Set()
      const done = (): void => {
        clearTimeout(timer)
        waits.delete(wait)
        if (waits.size === 0 && waiting.get(id) === waits) waiting.delete(id)
        resolve()
      }
      const wait = { said, heard: done }
      const timer = setTimeout(done, HEARD_MS)
      waiting.set(id, waits.add(wait))
    })
  const cancelCall: KtPanelTurns['cancelCall'] = (id, job) => {
    const said = deps.cancelCanvasCall(id, job)
    // Listening from before the answer can leave: it goes out only after this turn of the loop.
    return said === undefined ? undefined : hear(id, [said.slice(0, 60)])
  }
  const stopWhenHeard = async (
    id: string,
    conversation: Conversation,
    reason: Error
  ): Promise<void> => {
    const open = conversation.open
    conversation.stopped = true
    await hear(id, [reason.message.slice(0, 60)])
    // Stopped by someone else meanwhile: that was the user.
    if (conversation.open !== open) return
    const { ktFailure } = reason as Error & { ktFailure?: KtPanelStopCode }
    await stop(id, ktFailure ?? 'maybe-submitted')
  }

  const toolHeard: KtPanelTurns['toolHeard'] = (id, said) => {
    if (typeof said !== 'string') return
    for (const wait of waiting.get(id) ?? [])
      if (wait.said.some((one) => said.includes(one))) wait.heard()
  }

  const promoted: KtPanelTurns['promoted'] = (id) => conversations.get(id)?.open?.moved()

  const mark = (): number => failures

  const userSpoke: KtPanelTurns['userSpoke'] = (id, before) => {
    const conversation = conversations.get(id)
    if (conversation?.failure !== undefined && conversation.failure <= before)
      conversation.failure = undefined
  }

  return {
    admit,
    expected,
    started,
    ended,
    toolStarted,
    promoted,
    toolHeard,
    cancelCall,
    mark,
    userSpoke,
    recheck,
    stop,
    close
  }
}
