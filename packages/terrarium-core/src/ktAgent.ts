import type { KtCanvasCall } from './ktCanvasServer'
import type { KtConfirmRequest, KtContentPart, KtConversation, KtTurnEvent } from './ktClient'
import { KtConversations } from './ktConversations'
import { KtModelProfiles } from './ktModelProfiles'
import { createKtPanelStops, type KtPanelStops } from './ktPanelStops'
import type { KtModelRoute } from './ktModelRelay'
import { startKtPanelGateway, type KtPanelGateway, type KtPanelOptions } from './ktPanelGateway'
import type { KtRunning, KtRuntime } from './ktRuntime'

const DEFAULT_STOP_GRACE_MS = 1000
const CLOSED_ERROR = 'KT agent is closed.'
const ALREADY_RUNNING_ERROR = 'This conversation is already running.'

export type KtAgentTurn = {
  conversationId: string
  workDir: string
  userKeys: readonly (string | null)[]
  prepare(missed: number): { content: KtContentPart[]; model: KtModelRoute; contextTokens: number }
  signal: AbortSignal
  callTool: KtCanvasCall
  confirm: (request: KtConfirmRequest, signal: AbortSignal) => Promise<boolean>
  onEvent: (event: KtTurnEvent) => void
}

type OpenedConversation = {
  generation: number
  conversation: KtConversation
  contextTokens: number
}

type ActiveTurn = {
  stop(): void
  done: Promise<'completed' | 'cancelled'>
}

type RaceOutcome<T> =
  { kind: 'value'; value: T } | { kind: 'error'; error: unknown } | { kind: 'aborted' }

type StepOutcome<T> = { cancelled: true } | { cancelled: false; value: T }

type ClientOutcome =
  | { kind: 'value'; value: 'completed' | 'cancelled' }
  | { kind: 'error'; error: unknown }
  | { kind: 'timeout' }

function invokeOperation<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return operation()
  } catch (error) {
    return Promise.reject(error)
  }
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<RaceOutcome<T>> {
  if (signal.aborted) {
    void promise.catch(() => undefined)
    return Promise.resolve({ kind: 'aborted' })
  }
  return new Promise<RaceOutcome<T>>((resolve) => {
    let settled = false
    const cleanup = (): void => {
      signal.removeEventListener('abort', onAbort)
    }
    const finish = (outcome: RaceOutcome<T>): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve(outcome)
    }
    const onAbort = (): void => {
      void promise.catch(() => undefined)
      finish({ kind: 'aborted' })
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => finish({ kind: 'value', value }),
      (error: unknown) => finish({ kind: 'error', error })
    )
  })
}

async function waitStep<T>(promise: Promise<T>, signal: AbortSignal): Promise<StepOutcome<T>> {
  const outcome = await raceWithAbort(promise, signal)
  if (outcome.kind === 'aborted' || signal.aborted) return { cancelled: true }
  if (outcome.kind === 'error') throw outcome.error
  return { cancelled: false, value: outcome.value }
}

export class KtAgent {
  private readonly conversations: KtConversations
  private readonly profiles: KtModelProfiles
  private readonly panelStops: KtPanelStops
  private readonly runtime: Pick<KtRuntime, 'ensure' | 'close'>
  private readonly stopGraceMs: number
  private readonly active = new Map<string, ActiveTurn>()
  private readonly pendingCleanup = new Map<string, Promise<void>>()
  private readonly opened = new Map<string, OpenedConversation>()
  private readonly panels = new Set<KtPanelGateway>()
  private readonly panelModels = new Map<string, string>()
  private closed = false
  private closePromise: Promise<void> | null = null

  constructor(options: {
    userDataDir: string
    runtime: Pick<KtRuntime, 'ensure' | 'close'>
    stopGraceMs?: number
  }) {
    this.conversations = new KtConversations(options.userDataDir)
    this.profiles = new KtModelProfiles(options.userDataDir)
    this.panelStops = createKtPanelStops(options.userDataDir)
    this.runtime = options.runtime
    this.stopGraceMs = options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS
  }

  /** For the page of KohakuTerrarium's own extension, which runs its turns by itself. */
  async openPanel(options: KtPanelOptions): Promise<KtPanelGateway> {
    if (this.closed) throw new Error(CLOSED_ERROR)
    const gateway = await startKtPanelGateway({
      ensure: () => this.runtime.ensure(),
      profiles: this.profiles,
      options,
      chosen: this.panelModels,
      stops: this.panelStops,
      stopGraceMs: this.stopGraceMs
    })
    if (this.closed) {
      await gateway.close()
      throw new Error(CLOSED_ERROR)
    }
    this.panels.add(gateway)
    return gateway
  }

  runTurn(turn: KtAgentTurn): Promise<'completed' | 'cancelled'> {
    if (this.closed) return Promise.reject(new Error(CLOSED_ERROR))
    if (turn.signal.aborted) return Promise.resolve('cancelled')
    if (this.active.has(turn.conversationId)) {
      return Promise.reject(new Error(ALREADY_RUNNING_ERROR))
    }

    const control = new AbortController()
    const forwardAbort = (): void => {
      if (!control.signal.aborted) control.abort()
    }
    turn.signal.addEventListener('abort', forwardAbort, { once: true })
    const entry: ActiveTurn = {
      stop: () => {
        if (!control.signal.aborted) control.abort()
      },
      done: Promise.resolve('cancelled')
    }
    this.active.set(turn.conversationId, entry)
    const done = this.executeTurn(turn, control.signal)
    entry.done = done
    const finalize = (): void => {
      turn.signal.removeEventListener('abort', forwardAbort)
      if (this.active.get(turn.conversationId) === entry) {
        this.active.delete(turn.conversationId)
      }
    }
    done.then(finalize, finalize)
    return done
  }

  close(): Promise<void> {
    if (this.closePromise !== null) return this.closePromise
    this.closed = true
    const active = [...this.active.values()]
    for (const entry of active) entry.stop()
    const panels = [...this.panels].map((panel) => panel.close().catch(() => undefined))
    this.closePromise = (async () => {
      await Promise.all(panels)
      await Promise.all(
        active.map((entry) =>
          entry.done.then(
            () => undefined,
            () => undefined
          )
        )
      )
      await this.runtime.close()
    })()
    return this.closePromise
  }

  private addPendingCleanup(conversationId: string, tail: Promise<void>): void {
    const normalized = tail.then(
      () => undefined,
      () => undefined
    )
    const existing = this.pendingCleanup.get(conversationId)
    const combined =
      existing === undefined
        ? normalized
        : existing.then(
            () => normalized,
            () => normalized
          )
    this.pendingCleanup.set(conversationId, combined)
    combined.then(() => {
      if (this.pendingCleanup.get(conversationId) === combined) {
        this.pendingCleanup.delete(conversationId)
      }
    })
  }

  private async waitBackgroundStep<T>(
    conversationId: string,
    promise: Promise<T>,
    signal: AbortSignal
  ): Promise<StepOutcome<T>> {
    const outcome = await raceWithAbort(promise, signal)
    if (outcome.kind === 'aborted' || signal.aborted) {
      this.addPendingCleanup(
        conversationId,
        promise.then(
          () => undefined,
          () => undefined
        )
      )
      return { cancelled: true }
    }
    if (outcome.kind === 'error') throw outcome.error
    return { cancelled: false, value: outcome.value }
  }

  /**
   * False when the turn was cancelled meanwhile. Throws what the user is to read when the agent's
   * folder was changed during this run of KohakuTerrarium: no canvas turn then, and no model request.
   */
  private async passCreatureCheck(
    conversationId: string,
    running: KtRunning,
    signal: AbortSignal
  ): Promise<boolean> {
    if (signal.aborted) return false
    const troublePromise = invokeOperation(() => running.creatureTrouble())
    const trouble = await this.waitBackgroundStep(conversationId, troublePromise, signal)
    if (trouble.cancelled) return false
    if (trouble.value !== null) throw new Error(trouble.value)
    return true
  }

  private async executeTurn(
    turn: KtAgentTurn,
    signal: AbortSignal
  ): Promise<'completed' | 'cancelled'> {
    let endCanvasTurn: (() => void) | null = null
    let removeAbortListener: (() => void) | null = null
    let clearGraceTimer: (() => void) | null = null
    let turnReturned = false

    try {
      const priorCleanup = this.pendingCleanup.get(turn.conversationId)
      if (priorCleanup !== undefined) {
        const waited = await waitStep(priorCleanup, signal)
        if (waited.cancelled) return 'cancelled'
      }

      if (signal.aborted) return 'cancelled'
      const planPromise = invokeOperation(() =>
        this.conversations.plan(turn.conversationId, turn.userKeys)
      )
      const planned = await this.waitBackgroundStep(turn.conversationId, planPromise, signal)
      if (planned.cancelled) return 'cancelled'
      const plan = planned.value

      if (signal.aborted) return 'cancelled'
      const prepared = turn.prepare(plan.missed)

      const ensurePromise = invokeOperation(() => this.runtime.ensure())
      const ensured = await this.waitBackgroundStep(turn.conversationId, ensurePromise, signal)
      if (ensured.cancelled) return 'cancelled'
      const running: KtRunning = ensured.value

      let conversation: KtConversation

      const opened = this.opened.get(turn.conversationId)
      if (plan.kind === 'create' || opened?.generation !== running.generation) {
        // A conversation is made or continued, and loads the agent's folder as it is then.
        const restorePromise = invokeOperation(() => running.restoreCreature())
        const restored = await this.waitBackgroundStep(turn.conversationId, restorePromise, signal)
        if (restored.cancelled) return 'cancelled'
        // Refused before anything is made: KT would keep a conversation that nobody can use.
        if (!(await this.passCreatureCheck(turn.conversationId, running, signal))) {
          return 'cancelled'
        }
      }

      if (plan.kind === 'create') {
        const createPromise = invokeOperation(() =>
          running.client.create({ configPath: running.creaturePath, workDir: turn.workDir })
        )
        const created = await this.waitBackgroundStep(turn.conversationId, createPromise, signal)
        if (created.cancelled) return 'cancelled'
        conversation = created.value

        if (signal.aborted) return 'cancelled'
        const registerPromise = invokeOperation(() =>
          this.profiles.set(conversation.creatureId, prepared.contextTokens)
        )
        const registered = await this.waitBackgroundStep(
          turn.conversationId,
          registerPromise,
          signal
        )
        if (registered.cancelled) return 'cancelled'

        if (signal.aborted) return 'cancelled'
        const setModelPromise = invokeOperation(() =>
          running.client.setModel(conversation, `magicpot/${conversation.creatureId}`)
        )
        const modelSet = await this.waitBackgroundStep(turn.conversationId, setModelPromise, signal)
        if (modelSet.cancelled) return 'cancelled'

        this.opened.set(turn.conversationId, {
          generation: running.generation,
          conversation,
          contextTokens: prepared.contextTokens
        })
      } else {
        if (opened !== undefined && opened.generation === running.generation) {
          conversation = opened.conversation
          if (opened.contextTokens !== prepared.contextTokens) {
            if (signal.aborted) return 'cancelled'
            const registerPromise = invokeOperation(() =>
              this.profiles.set(conversation.creatureId, prepared.contextTokens)
            )
            const registered = await this.waitBackgroundStep(
              turn.conversationId,
              registerPromise,
              signal
            )
            if (registered.cancelled) return 'cancelled'
            if (signal.aborted) return 'cancelled'
            const setModelPromise = invokeOperation(() =>
              running.client.setModel(conversation, `magicpot/${conversation.creatureId}`)
            )
            const modelSet = await this.waitBackgroundStep(
              turn.conversationId,
              setModelPromise,
              signal
            )
            if (modelSet.cancelled) return 'cancelled'
            this.opened.set(turn.conversationId, {
              generation: running.generation,
              conversation,
              contextTokens: prepared.contextTokens
            })
          }
        } else {
          const creatureId = plan.creatureId
          if (signal.aborted) return 'cancelled'
          const registerPromise = invokeOperation(() =>
            this.profiles.set(creatureId, prepared.contextTokens)
          )
          const registered = await this.waitBackgroundStep(
            turn.conversationId,
            registerPromise,
            signal
          )
          if (registered.cancelled) return 'cancelled'

          if (signal.aborted) return 'cancelled'
          const resumePromise = invokeOperation(() => running.client.resume(creatureId))
          const resumed = await this.waitBackgroundStep(turn.conversationId, resumePromise, signal)
          if (resumed.cancelled) return 'cancelled'
          conversation = resumed.value

          if (signal.aborted) return 'cancelled'
          const setModelPromise = invokeOperation(() =>
            running.client.setModel(conversation, `magicpot/${creatureId}`)
          )
          const modelSet = await this.waitBackgroundStep(
            turn.conversationId,
            setModelPromise,
            signal
          )
          if (modelSet.cancelled) return 'cancelled'

          this.opened.set(turn.conversationId, {
            generation: running.generation,
            conversation,
            contextTokens: prepared.contextTokens
          })
        }
      }

      // Before every turn of the canvas, also in a conversation that was loaded long ago.
      if (!(await this.passCreatureCheck(turn.conversationId, running, signal))) return 'cancelled'

      if (signal.aborted) return 'cancelled'
      running.relay.setRoute(conversation.creatureId, prepared.model)
      const endTurn = running.canvas.openTurn(conversation.creatureId, turn.callTool)
      let canvasEnded = false
      const stopCanvas = (): void => {
        if (canvasEnded) return
        canvasEnded = true
        endTurn()
      }
      endCanvasTurn = stopCanvas

      let runPhase = false
      let clientSettled = false
      let graceTimer: ReturnType<typeof setTimeout> | null = null
      let resolveClientOutcome: ((outcome: ClientOutcome) => void) | null = null
      const clientOutcome = new Promise<ClientOutcome>((resolve) => {
        resolveClientOutcome = resolve
      })
      const finishClient = (outcome: ClientOutcome): void => {
        if (clientSettled) return
        clientSettled = true
        if (graceTimer !== null) {
          clearTimeout(graceTimer)
          graceTimer = null
        }
        if (resolveClientOutcome !== null) resolveClientOutcome(outcome)
      }

      let deliveredStarted = false
      let deliveredDone = false
      const deliveredFailures: Array<{ error: unknown }> = []
      let resolveDelivered: (() => void) | null = null
      const deliveredSettled = new Promise<void>((resolve) => {
        resolveDelivered = resolve
      })
      const finishDelivered = (failure: { error: unknown } | null): void => {
        if (deliveredDone) return
        deliveredDone = true
        if (failure !== null) deliveredFailures.push(failure)
        if (resolveDelivered !== null) resolveDelivered()
      }
      const onAccepted = (): void => {
        if (deliveredStarted) return
        deliveredStarted = true
        const deliveredPromise = invokeOperation(() =>
          this.conversations.delivered(turn.conversationId, conversation.creatureId, turn.userKeys)
        )
        deliveredPromise.then(
          () => finishDelivered(null),
          (error: unknown) => finishDelivered({ error })
        )
        if (turnReturned) {
          this.addPendingCleanup(turn.conversationId, deliveredSettled)
        }
      }

      const onAbort = (): void => {
        stopCanvas()
        if (!runPhase || clientSettled || graceTimer !== null) return
        graceTimer = setTimeout(() => {
          if (clientSettled) return
          running.relay.setRoute(conversation.creatureId, null)
          finishClient({ kind: 'timeout' })
        }, this.stopGraceMs)
      }
      signal.addEventListener('abort', onAbort, { once: true })
      removeAbortListener = () => signal.removeEventListener('abort', onAbort)
      clearGraceTimer = () => {
        if (graceTimer !== null) {
          clearTimeout(graceTimer)
          graceTimer = null
        }
      }
      if (signal.aborted) {
        onAbort()
        return 'cancelled'
      }

      runPhase = true
      let clientPromise: Promise<'completed' | 'cancelled'>
      try {
        clientPromise = running.client.runTurn({
          conversation,
          content: prepared.content,
          signal,
          onEvent: turn.onEvent,
          confirm: turn.confirm,
          onAccepted
        })
      } catch (error) {
        clientPromise = Promise.reject(error)
      }
      clientPromise.then(
        (value) => finishClient({ kind: 'value', value }),
        (error: unknown) => finishClient({ kind: 'error', error })
      )

      const outcome = await clientOutcome
      if (outcome.kind === 'timeout') {
        const clientTail = clientPromise.then(
          () => undefined,
          () => undefined
        )
        const cleanupTail = (async () => {
          await clientTail
          if (deliveredStarted) await deliveredSettled
        })()
        this.addPendingCleanup(turn.conversationId, cleanupTail)
        return 'cancelled'
      }

      let turnResult: 'completed' | 'cancelled' = 'completed'
      let turnError: { error: unknown } | null = null
      if (outcome.kind === 'error') {
        running.relay.setRoute(conversation.creatureId, null)
        if (signal.aborted) {
          turnResult = 'cancelled'
        } else {
          turnError = { error: outcome.error }
        }
      } else if (outcome.value === 'cancelled' || signal.aborted) {
        turnResult = 'cancelled'
      }

      if (deliveredStarted) await deliveredSettled
      if (turnError !== null) throw turnError.error
      const deliveredFailure = deliveredFailures[0]
      if (deliveredFailure !== undefined) throw deliveredFailure.error
      return turnResult
    } finally {
      turnReturned = true
      if (removeAbortListener !== null) removeAbortListener()
      if (clearGraceTimer !== null) clearGraceTimer()
      if (endCanvasTurn !== null) endCanvasTurn()
    }
  }
}
