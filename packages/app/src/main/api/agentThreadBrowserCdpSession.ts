/**
 * CDP session abstraction for the browser child (B5a).
 *
 * - Transport is injected (`send(method, params, sessionId?)` + message subscription); the
 *   Electron adapter is only a thin wrapper over `webContents.debugger` (see
 *   `createElectronDebuggerTransport`, not exercised in B5a tests).
 * - Follows SPIKE1 conclusions: `Target.setAutoAttach {autoAttach:true,
 *   waitForDebuggerOnStart:false, flatten:true}`; OOPIFs are tracked through the iframe target
 *   session tree (`Page.getFrameTree` on each session, child root frame id == targetId and its
 *   `parentId` links it into the frame tree).
 * - Every frame gets its own isolated world (`Page.createIsolatedWorld`) and the B3c injected
 *   script install expression (`buildInjectedScriptInstallExpression(frameSeq)`) is evaluated
 *   ONCE per execution context with `returnByValue:false`; the resulting objectId is retained.
 *   Context destruction / navigation invalidates the objectId and world; the next use
 *   reinstalls. Old snapshot refs therefore resolve to nothing (refCount 0).
 * - Every CDP command has a timeout and accepts an AbortSignal; abort rejects immediately and
 *   the aborted call issues no further CDP commands.
 */

import { buildInjectedScriptInstallExpression } from './agentThreadBrowserAriaInvoke'
import { AriaFrameSeqAllocator, mainFrameSeqAfterCommit } from './agentThreadBrowserAriaFrames'
import { PLAYWRIGHT_UTILITY_SCRIPT } from './agentThreadBrowserUtilityScript.generated'

export const BROWSER_CDP_WORLD_NAME = 'magicpot-browser'
export const BROWSER_CDP_DEFAULT_COMMAND_TIMEOUT_MS = 10000

export const buildUtilityScriptInstallExpression = (): string =>
  `\n      (() => {\n        const module = {};\n        ${PLAYWRIGHT_UTILITY_SCRIPT}\n        return new (module.exports.UtilityScript())(globalThis, false);\n      })();`

export type CdpMessage = Readonly<{
  method: string
  params?: Record<string, unknown>
  sessionId?: string
}>

export type CdpTransport = Readonly<{
  send(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<unknown>
  subscribe(listener: (message: CdpMessage) => void): () => void
}>

export type CdpTimers = Readonly<{
  now(): number
  setTimeout(handler: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}>

export type BrowserCdpSessionOptions = Readonly<{
  transport: CdpTransport
  timers?: CdpTimers
  defaultCommandTimeoutMs?: number
}>

export type BrowserCdpSendOptions = Readonly<{
  sessionId?: string
  timeoutMs?: number | null
  signal?: AbortSignal
}>

export class BrowserCdpError extends Error {
  readonly code: string
  readonly method?: string

  constructor(code: string, message: string, method?: string) {
    super(message)
    this.name = 'BrowserCdpError'
    this.code = code
    this.method = method
  }
}

export class BrowserCdpTimeoutError extends BrowserCdpError {
  readonly timeoutMs: number

  constructor(method: string, timeoutMs: number) {
    super('timeout', `CDP command timed out after ${timeoutMs} ms: ${method}`, method)
    this.name = 'BrowserCdpTimeoutError'
    this.timeoutMs = timeoutMs
  }
}

export class BrowserCdpAbortedError extends BrowserCdpError {
  constructor(method?: string) {
    super('aborted', 'CDP call aborted', method)
    this.name = 'BrowserCdpAbortedError'
  }
}

export class BrowserCdpDisconnectedError extends BrowserCdpError {
  constructor(method?: string) {
    super('disconnected', 'CDP session is disconnected', method)
    this.name = 'BrowserCdpDisconnectedError'
  }
}

export class BrowserCdpCommandError extends BrowserCdpError {
  constructor(method: string, message: string) {
    super('command', message, method)
    this.name = 'BrowserCdpCommandError'
  }
}

export type BrowserCdpFrame = Readonly<{
  frameId: string
  parentFrameId: string | null
  url: string
  loaderId: string
  sessionId: string | undefined
  sessionRoot: boolean
  frameSeq: number
  worldContextId: number | null
  installedScriptObjectId: string | null
}>

export type BrowserCdpFrameRuntime = Readonly<{
  frameId: string
  sessionId: string | undefined
  executionContextId: number
  objectId: string
  frameSeq: number
}>

export type BrowserCdpUtilityRuntime = Readonly<{
  frameId: string
  sessionId: string | undefined
  executionContextId: number
  objectId: string
  frameSeq: number
}>

export type BrowserCdpFrameNavigation = Readonly<{
  seq: number
  frameId: string
  loaderId: string
  url: string
  type: string
}>

export type BrowserCdpNavigatedWithin = Readonly<{
  seq: number
  frameId: string
  url: string
}>

export type BrowserCdpDocumentResponse = Readonly<{
  url: string
  status: number | null
  headers: Readonly<Record<string, string>>
  loaderId: string
  sequence: number
}>

export type BrowserCdpSignalBarrier = Readonly<{
  mainFrameId: string
  wait(): Promise<void>
  dispose(): void
}>

type PendingDocumentInfo = {
  documentId?: string
  requestId?: string
}

type StallingEvaluation = {
  reject: (error: Error) => void
}

type SignalBarrierRecord = {
  mainFrameId: string
  protectCount: number
  pendingNavigationWaiters: number
  settled: boolean
  disposed: boolean
  resolve: () => void
  promise: Promise<void>
  onNavigation?: (url: string) => void
}

type InternalFrame = {
  frameId: string
  parentFrameId: string | null
  url: string
  loaderId: string
  sessionId: string | undefined
  sessionRoot: boolean
  frameSeq: number
  worldContextId: number | null
  installedScriptObjectId: string | null
  worldPromise?: Promise<BrowserCdpFrameRuntime>
  worldGeneration: number
  utilityContextId: number | null
  utilityScriptObjectId: string | null
  utilityPromise?: Promise<BrowserCdpUtilityRuntime>
  utilityGeneration: number
  discoveryOrder: number
}

type SessionNode = {
  sessionId: string
  parentSessionId: string | undefined
  targetId: string | undefined
  type: string | undefined
  url: string
  initPromise?: Promise<void>
}

type EventWaiter = {
  method: string
  sessionId: string | undefined
  predicate?: (params: Record<string, unknown>) => boolean
  resolve: (params: Record<string, unknown>) => void
  reject: (error: BrowserCdpError) => void
  cleanup: () => void
}

type PendingSend = {
  reject: (error: BrowserCdpError) => void
}

type ContextWaiter = {
  frameId: string
  resolve: (contextId: number) => void
  reject: (error: BrowserCdpError) => void
}

type FrameWaiter = {
  frameId: string
  resolve: (frame: BrowserCdpFrame) => void
  reject: (error: BrowserCdpError) => void
}

type LifecycleWaiter = {
  frameId: string
  loaderId: string
  resolve: () => void
  reject: (error: BrowserCdpError) => void
  cleanup: () => void
}

const domContentKey = (frameId: string, loaderId: string): string => `${frameId}\u0000${loaderId}`
const contextKey = (sessionId: string | undefined, id: number): string =>
  `${sessionId ?? ''}\u0000${id}`

const defaultTimers: CdpTimers = {
  now: () => Date.now(),
  setTimeout: (handler, ms) => setTimeout(handler, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)
}

const normalizeHeaders = (value: unknown): Record<string, string> => {
  const headers: Record<string, string> = {}
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return headers
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw === 'string') headers[key.toLowerCase()] = raw
    else if (typeof raw === 'number' || typeof raw === 'boolean')
      headers[key.toLowerCase()] = String(raw)
  }
  return headers
}

export class BrowserCdpSession {
  private readonly transport: CdpTransport
  private readonly timers: CdpTimers
  private readonly defaultCommandTimeoutMs: number
  private readonly allocator = new AriaFrameSeqAllocator()
  private readonly sessions = new Map<string, SessionNode>()
  private readonly framesMap = new Map<string, InternalFrame>()
  private readonly contexts = new Map<
    string,
    {
      id: number
      sessionId: string | undefined
      frameId: string | undefined
      isDefault: boolean
      name: string
    }
  >()
  private readonly defaultContextByFrame = new Map<string, number>()
  private readonly documentResponses = new Map<string, BrowserCdpDocumentResponse>()
  private readonly documentResponsesByLoader = new Map<string, BrowserCdpDocumentResponse>()
  private readonly eventWaiters = new Set<EventWaiter>()
  private readonly pendingSends = new Map<number, PendingSend>()
  private readonly pendingSessionInits = new Set<Promise<void>>()
  private readonly contextWaiters = new Set<ContextWaiter>()
  private readonly frameWaiters = new Set<FrameWaiter>()
  private readonly lifecycleWaiters = new Set<LifecycleWaiter>()
  private readonly domContentLoadedKeys = new Set<string>()
  private readonly frameNavigations = new Map<string, BrowserCdpFrameNavigation>()
  private readonly navigatedWithins = new Map<string, BrowserCdpNavigatedWithin>()
  private readonly swapPreservedFrames = new Set<string>()
  private readonly pendingNavigations = new Map<string, PendingDocumentInfo>()
  private readonly documentRequestFrames = new Map<string, string>()
  private readonly requestSessionByRequestId = new Map<string, string | undefined>()
  private readonly stallingEvaluations = new Map<string, Set<StallingEvaluation>>()
  private readonly signalBarriers = new Set<SignalBarrierRecord>()
  private readonly disposeWaiters = new Set<() => void>()
  private closingCount = 0
  private readonly eventListeners = new Set<{
    method: string
    listener: (params: Record<string, unknown>, sessionId?: string) => void
  }>()
  private readonly dialogCounts = new Map<string | undefined, number>()
  private readonly dialogTypes = new Map<string | undefined, string>()
  private nextSendToken = 1
  private stateValue: 'idle' | 'starting' | 'ready' | 'disposed' = 'idle'
  private startPromise: Promise<void> | undefined
  private unsubscribe: (() => void) | undefined
  private mainFrameIdValue: string | undefined
  private documentResponseSequence = 0
  private downloadEventSequenceValue = 0
  private discoveryCounter = 0
  private frameNavigationSequence = 0
  private navigatedWithinSequence = 0

  constructor(options: BrowserCdpSessionOptions) {
    this.transport = options.transport
    this.timers = options.timers ?? defaultTimers
    this.defaultCommandTimeoutMs =
      options.defaultCommandTimeoutMs ?? BROWSER_CDP_DEFAULT_COMMAND_TIMEOUT_MS
  }

  get state(): 'idle' | 'starting' | 'ready' | 'disposed' {
    return this.stateValue
  }

  get isDisposed(): boolean {
    return this.stateValue === 'disposed'
  }

  get isClosing(): boolean {
    return this.closingCount > 0
  }

  beginClosing(): void {
    this.closingCount += 1
  }

  endClosing(): void {
    if (this.closingCount > 0) this.closingCount -= 1
  }

  markPageClosed(): void {
    this.mainFrameIdValue = undefined
    const error = new BrowserCdpCommandError('Page.close', 'page closed')
    for (const pending of [...this.pendingSends.values()]) pending.reject(error)
    this.pendingSends.clear()
    for (const waiter of [...this.eventWaiters]) {
      waiter.cleanup()
      waiter.reject(error)
    }
    this.eventWaiters.clear()
    for (const waiter of [...this.contextWaiters]) waiter.reject(error)
    this.contextWaiters.clear()
    for (const waiter of [...this.frameWaiters]) waiter.reject(error)
    this.frameWaiters.clear()
    for (const waiter of [...this.lifecycleWaiters]) {
      waiter.cleanup()
      waiter.reject(error)
    }
    this.lifecycleWaiters.clear()
    this.closingCount = 0
  }

  waitForDisposed(): { promise: Promise<void>; cancel: () => void } {
    if (this.isDisposed) return { promise: Promise.resolve(), cancel: () => {} }
    let resolver!: () => void
    const promise = new Promise<void>((resolve) => {
      resolver = resolve
      this.disposeWaiters.add(resolve)
    })
    return {
      promise,
      cancel: () => {
        this.disposeWaiters.delete(resolver)
      }
    }
  }

  get mainFrameId(): string | undefined {
    return this.mainFrameIdValue
  }

  now(): number {
    return this.timers.now()
  }

  sleep(ms: number, options: { signal?: AbortSignal } = {}): Promise<void> {
    const signal = options.signal
    if (signal?.aborted) return Promise.reject(new BrowserCdpAbortedError())
    if (ms <= 0) return Promise.resolve()
    return new Promise<void>((resolve, reject) => {
      let settled = false
      let timer: unknown = null
      const onAbort = (): void => {
        finish()
        reject(new BrowserCdpAbortedError())
      }
      const finish = (): void => {
        if (settled) return
        settled = true
        if (timer !== null) {
          this.timers.clearTimeout(timer)
          timer = null
        }
        signal?.removeEventListener('abort', onAbort)
      }
      timer = this.timers.setTimeout(() => {
        finish()
        resolve()
      }, ms)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  hasPendingNavigation(frameId: string): boolean {
    return this.pendingNavigations.has(frameId)
  }

  onEvent(
    method: string,
    listener: (params: Record<string, unknown>, sessionId?: string) => void
  ): () => void {
    const entry = { method, listener }
    this.eventListeners.add(entry)
    return () => this.eventListeners.delete(entry)
  }

  hasOpenJavascriptDialog(): boolean {
    for (const count of this.dialogCounts.values()) {
      if (count > 0) return true
    }
    return false
  }

  /** Playwright Frame.raceAgainstEvaluationStallingEvents (coreBundle 22982-22996). */
  async raceAgainstEvaluationStallingEvents<T>(
    frameId: string,
    operation: Promise<T> | (() => Promise<T>),
    options: { signal?: AbortSignal } = {}
  ): Promise<T> {
    if (this.pendingNavigations.has(frameId)) {
      throw new Error('Frame is currently attempting a navigation')
    }
    if (this.hasOpenJavascriptDialog()) {
      throw new Error('Open JavaScript dialog prevents evaluation')
    }
    if (options.signal?.aborted) throw new BrowserCdpAbortedError()
    let rejectStalling!: (error: Error) => void
    const stalling = new Promise<never>((_resolve, reject) => {
      rejectStalling = reject
    })
    const entry: StallingEvaluation = { reject: (error) => rejectStalling(error) }
    let set = this.stallingEvaluations.get(frameId)
    if (set === undefined) {
      set = new Set()
      this.stallingEvaluations.set(frameId, set)
    }
    set.add(entry)
    try {
      const operationPromise = typeof operation === 'function' ? operation() : operation
      return await Promise.race([operationPromise, stalling])
    } finally {
      set.delete(entry)
      if (set.size === 0) this.stallingEvaluations.delete(frameId)
    }
  }

  /** Playwright SignalBarrier subset used by frameManager.waitForSignalsCreatedBy. */
  createSignalBarrier(
    mainFrameId: string,
    onNavigation?: (url: string) => void
  ): BrowserCdpSignalBarrier {
    let resolveBarrier!: () => void
    const promise = new Promise<void>((resolve) => {
      resolveBarrier = resolve
    })
    const barrier: SignalBarrierRecord = {
      mainFrameId,
      protectCount: 1,
      pendingNavigationWaiters: 0,
      settled: false,
      disposed: false,
      resolve: () => {
        if (barrier.settled) return
        barrier.settled = true
        resolveBarrier()
      },
      promise,
      ...(onNavigation === undefined ? {} : { onNavigation })
    }
    this.signalBarriers.add(barrier)
    const releaseOne = (): void => {
      if (barrier.settled) return
      barrier.protectCount -= 1
      if (barrier.protectCount <= 0) barrier.resolve()
    }
    return Object.freeze({
      mainFrameId,
      wait: () => {
        releaseOne()
        return promise
      },
      dispose: () => {
        if (barrier.disposed) return
        barrier.disposed = true
        this.signalBarriers.delete(barrier)
        barrier.resolve()
      }
    })
  }

  async start(options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<void> {
    if (this.stateValue === 'disposed') throw new BrowserCdpDisconnectedError()
    if (this.stateValue === 'ready') return
    if (this.startPromise !== undefined) return this.startPromise
    this.stateValue = 'starting'
    const sendOptions = { signal: options.signal, timeoutMs: options.timeoutMs }
    this.startPromise = (async () => {
      this.unsubscribe = this.transport.subscribe((message) => this.handleMessage(message))
      const focusEmulation = this.send(
        'Emulation.setFocusEmulationEnabled',
        { enabled: true },
        sendOptions
      ).catch(() => undefined)
      await this.send('Page.enable', {}, sendOptions)
      await this.send('Page.setLifecycleEventsEnabled', { enabled: true }, sendOptions)
      await this.send('Runtime.enable', {}, sendOptions)
      await focusEmulation
      await this.send('Network.enable', {}, sendOptions)
      await this.send(
        'Target.setAutoAttach',
        { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
        sendOptions
      )
      await this.refreshFrameTree(sendOptions)
      this.stateValue = 'ready'
    })().catch((error: unknown) => {
      this.startPromise = undefined
      if (this.stateValue === 'starting') this.stateValue = 'idle'
      throw error
    })
    return this.startPromise
  }

  dispose(): void {
    if (this.stateValue === 'disposed') return
    this.stateValue = 'disposed'
    try {
      this.unsubscribe?.()
    } catch {
      /* transport already gone */
    }
    this.unsubscribe = undefined
    const sendError = new BrowserCdpDisconnectedError()
    for (const pending of [...this.pendingSends.values()]) pending.reject(sendError)
    this.pendingSends.clear()
    for (const waiter of [...this.eventWaiters]) {
      waiter.cleanup()
      waiter.reject(sendError)
    }
    this.eventWaiters.clear()
    for (const waiter of [...this.contextWaiters]) waiter.reject(sendError)
    this.contextWaiters.clear()
    for (const waiter of [...this.frameWaiters]) waiter.reject(sendError)
    this.frameWaiters.clear()
    for (const waiter of [...this.lifecycleWaiters]) {
      waiter.cleanup()
      waiter.reject(sendError)
    }
    this.lifecycleWaiters.clear()
    for (const [, set] of [...this.stallingEvaluations]) {
      for (const entry of [...set]) entry.reject(sendError)
    }
    this.stallingEvaluations.clear()
    for (const barrier of [...this.signalBarriers]) {
      barrier.disposed = true
      barrier.resolve()
    }
    this.signalBarriers.clear()
    for (const resolve of [...this.disposeWaiters]) resolve()
    this.disposeWaiters.clear()
    this.pendingNavigations.clear()
    this.documentRequestFrames.clear()
    this.requestSessionByRequestId.clear()
    this.dialogCounts.clear()
    this.dialogTypes.clear()
    this.framesMap.clear()
    this.sessions.clear()
    this.contexts.clear()
    this.defaultContextByFrame.clear()
  }

  send(
    method: string,
    params: Record<string, unknown> = {},
    options: BrowserCdpSendOptions = {}
  ): Promise<unknown> {
    if (this.stateValue === 'disposed') {
      return Promise.reject(new BrowserCdpDisconnectedError(method))
    }
    const signal = options.signal
    if (signal?.aborted) return Promise.reject(new BrowserCdpAbortedError(method))
    const timeoutMs = options.timeoutMs ?? this.defaultCommandTimeoutMs
    const noTimeout = options.timeoutMs === null
    if (!noTimeout && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
      return Promise.reject(new BrowserCdpTimeoutError(method, timeoutMs))
    }
    const token = this.nextSendToken++
    return new Promise<unknown>((resolve, reject) => {
      let settled = false
      let timer: unknown = null
      const finish = (callback: () => void): void => {
        if (settled) return
        settled = true
        if (timer !== null) {
          this.timers.clearTimeout(timer)
          timer = null
        }
        signal?.removeEventListener('abort', onAbort)
        this.pendingSends.delete(token)
        callback()
      }
      const onAbort = (): void => finish(() => reject(new BrowserCdpAbortedError(method)))
      if (signal !== undefined) signal.addEventListener('abort', onAbort, { once: true })
      if (!noTimeout) {
        timer = this.timers.setTimeout(
          () => finish(() => reject(new BrowserCdpTimeoutError(method, timeoutMs))),
          timeoutMs
        )
      }
      this.pendingSends.set(token, {
        reject: (error) => finish(() => reject(error))
      })
      let sent: Promise<unknown>
      try {
        sent =
          options.sessionId === undefined
            ? this.transport.send(method, params)
            : this.transport.send(method, params, options.sessionId)
      } catch (error) {
        finish(() => reject(this.wrapSendError(method, error)))
        return
      }
      Promise.resolve(sent).then(
        (value) => finish(() => resolve(value)),
        (error: unknown) => finish(() => reject(this.wrapSendError(method, error)))
      )
    })
  }

  waitForEvent(
    method: string,
    options: {
      sessionId?: string
      timeoutMs?: number | null
      signal?: AbortSignal
      predicate?: (params: Record<string, unknown>) => boolean
    } = {}
  ): Promise<Record<string, unknown>> {
    if (this.stateValue === 'disposed')
      return Promise.reject(new BrowserCdpDisconnectedError(method))
    const signal = options.signal
    if (signal?.aborted) return Promise.reject(new BrowserCdpAbortedError(method))
    const timeoutMs = options.timeoutMs ?? this.defaultCommandTimeoutMs
    const noTimeout = options.timeoutMs === null
    if (!noTimeout && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
      return Promise.reject(new BrowserCdpTimeoutError(method, timeoutMs))
    }
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      let settled = false
      let timer: unknown = null
      const waiter: EventWaiter = {
        method,
        sessionId: options.sessionId,
        predicate: options.predicate,
        resolve: (params) => {
          if (settled) return
          settled = true
          waiter.cleanup()
          resolve(params)
        },
        reject: (error) => {
          if (settled) return
          settled = true
          waiter.cleanup()
          reject(error)
        },
        cleanup: () => {
          if (timer !== null) {
            this.timers.clearTimeout(timer)
            timer = null
          }
          signal?.removeEventListener('abort', onAbort)
          this.eventWaiters.delete(waiter)
        }
      }
      const onAbort = (): void => waiter.reject(new BrowserCdpAbortedError(method))
      if (signal !== undefined) signal.addEventListener('abort', onAbort, { once: true })
      if (!noTimeout) {
        timer = this.timers.setTimeout(
          () => waiter.reject(new BrowserCdpTimeoutError(method, timeoutMs)),
          timeoutMs
        )
      }
      this.eventWaiters.add(waiter)
    })
  }

  frames(): readonly BrowserCdpFrame[] {
    return [...this.framesMap.values()].map((frame) => this.publicFrame(frame))
  }

  /** Deterministic pre-order (main frame first, then children in discovery order). */
  framesInOrder(): readonly BrowserCdpFrame[] {
    const children = new Map<string | null, InternalFrame[]>()
    for (const frame of this.framesMap.values()) {
      const list = children.get(frame.parentFrameId) ?? []
      list.push(frame)
      children.set(frame.parentFrameId, list)
    }
    for (const list of children.values()) {
      list.sort((left, right) => left.discoveryOrder - right.discoveryOrder)
    }
    const out: InternalFrame[] = []
    const visited = new Set<string>()
    const visit = (frame: InternalFrame): void => {
      if (visited.has(frame.frameId)) return
      visited.add(frame.frameId)
      out.push(frame)
      for (const child of children.get(frame.frameId) ?? []) visit(child)
    }
    if (this.mainFrameIdValue !== undefined) {
      const main = this.framesMap.get(this.mainFrameIdValue)
      if (main !== undefined) visit(main)
    }
    for (const frame of this.framesMap.values()) if (!visited.has(frame.frameId)) visit(frame)
    return out.map((frame) => this.publicFrame(frame))
  }

  getFrame(frameId: string): BrowserCdpFrame | undefined {
    const frame = this.framesMap.get(frameId)
    return frame === undefined ? undefined : this.publicFrame(frame)
  }

  frameBySeq(frameSeq: number): BrowserCdpFrame | undefined {
    for (const frame of this.framesMap.values()) {
      if (frame.frameSeq === frameSeq) return this.publicFrame(frame)
    }
    return undefined
  }

  attachedSessionIds(): readonly string[] {
    return [...this.sessions.keys()]
  }

  defaultContextIdForFrame(frameId: string): number | null {
    const contextId = this.defaultContextByFrame.get(frameId)
    if (contextId === undefined) return null
    const frame = this.framesMap.get(frameId)
    const context = this.contexts.get(contextKey(frame?.sessionId, contextId))
    if (context === undefined || !context.isDefault) return null
    return contextId
  }

  existingIsolatedWorldRuntimeForFrame(frameId: string): BrowserCdpFrameRuntime | null {
    const frame = this.framesMap.get(frameId)
    if (frame === undefined) return null
    if (frame.worldContextId === null || frame.installedScriptObjectId === null) return null
    const context = this.contexts.get(contextKey(frame.sessionId, frame.worldContextId))
    if (context === undefined || context.frameId !== frame.frameId) return null
    return this.runtimeFor(frame, frame.worldContextId, frame.installedScriptObjectId)
  }

  mainDocumentDomContentReady(): boolean {
    const mainId = this.mainFrameIdValue
    if (mainId === undefined) return false
    const frame = this.framesMap.get(mainId)
    return frame === undefined ? false : this.isDomContentLoaded(mainId, frame.loaderId)
  }

  isDomContentLoaded(frameId: string, loaderId: string): boolean {
    return this.domContentLoadedKeys.has(domContentKey(frameId, loaderId))
  }

  frameNavigation(frameId: string): BrowserCdpFrameNavigation | null {
    return this.frameNavigations.get(frameId) ?? null
  }

  navigatedWithin(frameId: string): BrowserCdpNavigatedWithin | null {
    return this.navigatedWithins.get(frameId) ?? null
  }

  documentResponseForLoader(frameId: string, loaderId: string): BrowserCdpDocumentResponse | null {
    if (loaderId.length > 0) {
      const exact = this.documentResponsesByLoader.get(`${frameId}\u0000${loaderId}`)
      if (exact !== undefined) return exact
    }
    return this.documentResponses.get(frameId) ?? null
  }

  downloadEventSequence(): number {
    return this.downloadEventSequenceValue
  }

  documentResponse(frameId: string): BrowserCdpDocumentResponse | null {
    return this.documentResponses.get(frameId) ?? null
  }

  ensureFrameWorld(
    frameId: string,
    options?: { timeoutMs?: number | null; signal?: AbortSignal }
  ): Promise<BrowserCdpFrameRuntime> {
    const operation = this.ensureFrameWorldShared(frameId)
    return options === undefined ? operation : this.raceWithCaller(operation, options)
  }

  private ensureFrameWorldShared(frameId: string): Promise<BrowserCdpFrameRuntime> {
    const frame = this.framesMap.get(frameId)
    if (frame === undefined) {
      return Promise.reject(
        new BrowserCdpCommandError('Page.createIsolatedWorld', `frame not found: ${frameId}`)
      )
    }
    if (frame.worldContextId !== null && frame.installedScriptObjectId !== null) {
      return Promise.resolve(
        this.runtimeFor(frame, frame.worldContextId, frame.installedScriptObjectId)
      )
    }
    if (frame.worldPromise !== undefined) return frame.worldPromise
    const generation = frame.worldGeneration
    const promise = this.installFrameWorld(frame, generation)
    frame.worldPromise = promise
    void promise.then(
      () => {
        if (frame.worldPromise === promise) frame.worldPromise = undefined
      },
      () => {
        if (frame.worldPromise === promise) frame.worldPromise = undefined
      }
    )
    return promise
  }

  ensureFrameWorldForCaller(
    frameId: string,
    options: { timeoutMs: number | null; signal?: AbortSignal }
  ): Promise<BrowserCdpFrameRuntime> {
    return this.ensureFrameWorld(frameId, options)
  }

  ensureUtilityScript(
    frameId: string,
    options?: { timeoutMs?: number | null; signal?: AbortSignal }
  ): Promise<BrowserCdpUtilityRuntime> {
    const operation = this.ensureUtilityScriptShared(frameId)
    return options === undefined ? operation : this.raceWithCaller(operation, options)
  }

  private ensureUtilityScriptShared(frameId: string): Promise<BrowserCdpUtilityRuntime> {
    const frame = this.framesMap.get(frameId)
    if (frame === undefined) {
      return Promise.reject(
        new BrowserCdpCommandError('Runtime.callFunctionOn', `frame not found: ${frameId}`)
      )
    }
    const defaultContextId = this.defaultContextIdForFrame(frameId)
    if (
      frame.utilityContextId !== null &&
      frame.utilityScriptObjectId !== null &&
      (defaultContextId === null || frame.utilityContextId === defaultContextId)
    ) {
      return Promise.resolve(
        this.utilityRuntimeFor(frame, frame.utilityContextId, frame.utilityScriptObjectId)
      )
    }
    if (frame.utilityPromise !== undefined) return frame.utilityPromise
    const generation = frame.utilityGeneration
    const promise = this.installUtilityScript(frame, generation)
    frame.utilityPromise = promise
    void promise.then(
      () => {
        if (frame.utilityPromise === promise) frame.utilityPromise = undefined
      },
      () => {
        if (frame.utilityPromise === promise) frame.utilityPromise = undefined
      }
    )
    return promise
  }

  ensureUtilityScriptForCaller(
    frameId: string,
    options: { timeoutMs: number | null; signal?: AbortSignal }
  ): Promise<BrowserCdpUtilityRuntime> {
    return this.ensureUtilityScript(frameId, options)
  }

  waitForDefaultContext(
    frameId: string,
    options: { timeoutMs: number | null; signal?: AbortSignal }
  ): Promise<number> {
    return this.raceWithCaller(this.waitForDefaultContextInternal(frameId), options)
  }

  private waitForDefaultContextInternal(frameId: string): Promise<number> {
    const existing = this.defaultContextIdForFrame(frameId)
    if (existing !== null) return Promise.resolve(existing)
    if (this.stateValue === 'disposed') {
      return Promise.reject(new BrowserCdpDisconnectedError('Runtime.callFunctionOn'))
    }
    return new Promise<number>((resolve, reject) => {
      const waiter: ContextWaiter = { frameId, resolve, reject }
      this.contextWaiters.add(waiter)
    })
  }

  waitForFrame(
    frameId: string,
    options: { timeoutMs?: number | null; signal?: AbortSignal } = {}
  ): Promise<BrowserCdpFrame> {
    const existing = this.getFrame(frameId)
    if (existing !== undefined) return Promise.resolve(existing)
    if (this.stateValue === 'disposed') {
      return Promise.reject(new BrowserCdpDisconnectedError('Page.getFrameTree'))
    }
    const signal = options.signal
    if (signal?.aborted) return Promise.reject(new BrowserCdpAbortedError('Page.getFrameTree'))
    return new Promise<BrowserCdpFrame>((resolve, reject) => {
      let settled = false
      let timer: unknown = null
      const waiter: FrameWaiter = {
        frameId,
        resolve: (frame) => {
          if (settled) return
          settled = true
          cleanup()
          resolve(frame)
        },
        reject: (error) => {
          if (settled) return
          settled = true
          cleanup()
          reject(error)
        }
      }
      const onAbort = (): void => waiter.reject(new BrowserCdpAbortedError('Page.getFrameTree'))
      const cleanup = (): void => {
        if (timer !== null) {
          this.timers.clearTimeout(timer)
          timer = null
        }
        signal?.removeEventListener('abort', onAbort)
        this.frameWaiters.delete(waiter)
      }
      this.frameWaiters.add(waiter)
      if (signal !== undefined) signal.addEventListener('abort', onAbort, { once: true })
      const timeoutMs = options.timeoutMs
      if (timeoutMs !== undefined && timeoutMs !== null) {
        if (timeoutMs <= 0) {
          queueMicrotask(() => waiter.reject(new BrowserCdpTimeoutError('Page.getFrameTree', 0)))
        } else {
          timer = this.timers.setTimeout(
            () => waiter.reject(new BrowserCdpTimeoutError('Page.getFrameTree', timeoutMs)),
            timeoutMs
          )
        }
      }
    })
  }

  waitForDomContentLoaded(
    frameId: string,
    loaderId: string,
    options: { timeoutMs: number | null; signal?: AbortSignal }
  ): Promise<void> {
    if (this.isDomContentLoaded(frameId, loaderId)) return Promise.resolve()
    if (this.stateValue === 'disposed') {
      return Promise.reject(new BrowserCdpDisconnectedError('Page.lifecycleEvent'))
    }
    const signal = options.signal
    if (signal?.aborted) return Promise.reject(new BrowserCdpAbortedError('Page.lifecycleEvent'))
    return new Promise<void>((resolve, reject) => {
      let settled = false
      let timer: unknown = null
      const waiter: LifecycleWaiter = {
        frameId,
        loaderId,
        resolve: () => {
          if (settled) return
          settled = true
          waiter.cleanup()
          resolve()
        },
        reject: (error) => {
          if (settled) return
          settled = true
          waiter.cleanup()
          reject(error)
        },
        cleanup: () => {
          if (timer !== null) {
            this.timers.clearTimeout(timer)
            timer = null
          }
          signal?.removeEventListener('abort', onAbort)
          this.lifecycleWaiters.delete(waiter)
        }
      }
      const onAbort = (): void => waiter.reject(new BrowserCdpAbortedError('Page.lifecycleEvent'))
      this.lifecycleWaiters.add(waiter)
      if (signal !== undefined) signal.addEventListener('abort', onAbort, { once: true })
      const waitTimeoutMs = options.timeoutMs
      if (waitTimeoutMs !== null) {
        if (waitTimeoutMs <= 0) {
          queueMicrotask(() => waiter.reject(new BrowserCdpTimeoutError('Page.lifecycleEvent', 0)))
        } else {
          timer = this.timers.setTimeout(
            () => waiter.reject(new BrowserCdpTimeoutError('Page.lifecycleEvent', waitTimeoutMs)),
            waitTimeoutMs
          )
        }
      }
      if (this.isDomContentLoaded(frameId, loaderId)) waiter.resolve()
    })
  }

  raceWithCaller<T>(
    operation: Promise<T>,
    options: { timeoutMs?: number | null; signal?: AbortSignal }
  ): Promise<T> {
    const signal = options.signal
    if (signal?.aborted) return Promise.reject(new BrowserCdpAbortedError())
    return new Promise<T>((resolve, reject) => {
      let settled = false
      let timer: unknown = null
      const finish = (callback: () => void): void => {
        if (settled) return
        settled = true
        if (timer !== null) {
          this.timers.clearTimeout(timer)
          timer = null
        }
        signal?.removeEventListener('abort', onAbort)
        callback()
      }
      const onAbort = (): void => finish(() => reject(new BrowserCdpAbortedError()))
      if (signal !== undefined) signal.addEventListener('abort', onAbort, { once: true })
      void Promise.resolve(operation).then(
        (value) => finish(() => resolve(value)),
        (error: unknown) => finish(() => reject(error))
      )
      const timeoutMs = options.timeoutMs
      if (timeoutMs !== undefined && timeoutMs !== null) {
        if (timeoutMs <= 0) {
          queueMicrotask(() =>
            finish(() => reject(new BrowserCdpTimeoutError('caller', timeoutMs)))
          )
        } else {
          timer = this.timers.setTimeout(
            () => finish(() => reject(new BrowserCdpTimeoutError('caller', timeoutMs))),
            timeoutMs
          )
        }
      }
    })
  }

  hasPendingSessionInits(): boolean {
    return this.pendingSessionInits.size > 0
  }

  async waitForPendingSessions(): Promise<void> {
    while (this.pendingSessionInits.size > 0) {
      await Promise.all(
        [...this.pendingSessionInits].map((promise) => promise.catch(() => undefined))
      )
    }
  }

  /** Shared installation owned by the session (own command timeout, no caller signal). */
  private async installFrameWorld(
    frame: InternalFrame,
    generation: number
  ): Promise<BrowserCdpFrameRuntime> {
    const sendOptions = { sessionId: frame.sessionId }
    if (frame.worldContextId === null) {
      const created = await this.send(
        'Page.createIsolatedWorld',
        { frameId: frame.frameId, worldName: BROWSER_CDP_WORLD_NAME },
        sendOptions
      )
      if (
        typeof created !== 'object' ||
        created === null ||
        typeof (created as { executionContextId?: unknown }).executionContextId !== 'number'
      ) {
        throw new BrowserCdpCommandError(
          'Page.createIsolatedWorld',
          'isolated world creation returned no executionContextId'
        )
      }
      const contextId = (created as { executionContextId: number }).executionContextId
      if (frame.worldGeneration !== generation || !this.framesMap.has(frame.frameId)) {
        throw new BrowserCdpCommandError(
          'Page.createIsolatedWorld',
          'Execution context was destroyed during injected script install'
        )
      }
      frame.worldContextId = contextId
      frame.installedScriptObjectId = null
    }
    const contextId = frame.worldContextId
    let evaluated: unknown
    try {
      evaluated = await this.send(
        'Runtime.evaluate',
        {
          expression: buildInjectedScriptInstallExpression(frame.frameSeq),
          contextId,
          returnByValue: false,
          awaitPromise: false
        },
        sendOptions
      )
    } catch (error) {
      if (frame.worldGeneration === generation) {
        frame.worldContextId = null
        frame.installedScriptObjectId = null
      }
      throw error
    }
    const record = evaluated as {
      result?: { objectId?: unknown }
      exceptionDetails?: { text?: string; exception?: { description?: string } }
    }
    if (record?.exceptionDetails !== undefined) {
      if (frame.worldGeneration === generation) {
        frame.worldContextId = null
        frame.installedScriptObjectId = null
      }
      throw new BrowserCdpCommandError(
        'Runtime.evaluate',
        'injected script install failed: ' +
          String(
            record.exceptionDetails.exception?.description ?? record.exceptionDetails.text ?? ''
          )
      )
    }
    const resolvedObjectId = record?.result?.objectId
    if (typeof resolvedObjectId !== 'string' || resolvedObjectId.length === 0) {
      if (frame.worldGeneration === generation) {
        frame.worldContextId = null
        frame.installedScriptObjectId = null
      }
      throw new BrowserCdpCommandError(
        'Runtime.evaluate',
        'injected script install returned no objectId'
      )
    }
    if (
      frame.worldGeneration !== generation ||
      !this.framesMap.has(frame.frameId) ||
      frame.worldContextId !== contextId
    ) {
      throw new BrowserCdpCommandError(
        'Runtime.evaluate',
        'Execution context was destroyed during injected script install'
      )
    }
    frame.installedScriptObjectId = resolvedObjectId
    return this.runtimeFor(frame, contextId, resolvedObjectId)
  }

  private async installUtilityScript(
    frame: InternalFrame,
    generation: number
  ): Promise<BrowserCdpUtilityRuntime> {
    const contextId = await this.waitForDefaultContextInternal(frame.frameId)
    if (frame.utilityGeneration !== generation || !this.framesMap.has(frame.frameId)) {
      throw new BrowserCdpCommandError(
        'Runtime.evaluate',
        'Execution context was destroyed during utility script install'
      )
    }
    if (frame.utilityContextId === contextId && frame.utilityScriptObjectId !== null) {
      return this.utilityRuntimeFor(frame, contextId, frame.utilityScriptObjectId)
    }
    let evaluated: unknown
    try {
      evaluated = await this.send(
        'Runtime.evaluate',
        {
          expression: buildUtilityScriptInstallExpression(),
          contextId,
          returnByValue: false,
          awaitPromise: false
        },
        { sessionId: frame.sessionId }
      )
    } catch (error) {
      if (frame.utilityGeneration === generation) {
        frame.utilityContextId = null
        frame.utilityScriptObjectId = null
      }
      throw error
    }
    const record = evaluated as {
      result?: { objectId?: unknown }
      exceptionDetails?: { text?: string; exception?: { description?: string } }
    }
    if (record?.exceptionDetails !== undefined) {
      if (frame.utilityGeneration === generation) {
        frame.utilityContextId = null
        frame.utilityScriptObjectId = null
      }
      throw new BrowserCdpCommandError(
        'Runtime.evaluate',
        'utility script install failed: ' +
          String(
            record.exceptionDetails.exception?.description ?? record.exceptionDetails.text ?? ''
          )
      )
    }
    const objectId = record?.result?.objectId
    if (typeof objectId !== 'string' || objectId.length === 0) {
      if (frame.utilityGeneration === generation) {
        frame.utilityContextId = null
        frame.utilityScriptObjectId = null
      }
      throw new BrowserCdpCommandError(
        'Runtime.evaluate',
        'utility script install returned no objectId'
      )
    }
    if (
      frame.utilityGeneration !== generation ||
      !this.framesMap.has(frame.frameId) ||
      this.defaultContextIdForFrame(frame.frameId) !== contextId
    ) {
      throw new BrowserCdpCommandError(
        'Runtime.evaluate',
        'Execution context was destroyed during utility script install'
      )
    }
    frame.utilityContextId = contextId
    frame.utilityScriptObjectId = objectId
    return this.utilityRuntimeFor(frame, contextId, objectId)
  }

  private utilityRuntimeFor(
    frame: InternalFrame,
    executionContextId: number,
    objectId: string
  ): BrowserCdpUtilityRuntime {
    return Object.freeze({
      frameId: frame.frameId,
      sessionId: frame.sessionId,
      executionContextId,
      objectId,
      frameSeq: frame.frameSeq
    })
  }

  async refreshFrameTree(
    options: { signal?: AbortSignal; timeoutMs?: number } = {}
  ): Promise<void> {
    if (this.stateValue === 'disposed') throw new BrowserCdpDisconnectedError('Page.getFrameTree')
    await this.waitForPendingSessions()
    const sessionIds: Array<{ sessionId: string | undefined }> = [{ sessionId: undefined }]
    for (const sessionId of this.sessions.keys()) sessionIds.push({ sessionId })
    for (const entry of sessionIds) {
      const result = await this.send(
        'Page.getFrameTree',
        {},
        { ...options, sessionId: entry.sessionId }
      )
      this.mergeFrameTree(result, entry.sessionId)
    }
  }

  private runtimeFor(
    frame: InternalFrame,
    executionContextId: number,
    objectId: string
  ): BrowserCdpFrameRuntime {
    return Object.freeze({
      frameId: frame.frameId,
      sessionId: frame.sessionId,
      executionContextId,
      objectId,
      frameSeq: frame.frameSeq
    })
  }

  private publicFrame(frame: InternalFrame): BrowserCdpFrame {
    return Object.freeze({
      frameId: frame.frameId,
      parentFrameId: frame.parentFrameId,
      url: frame.url,
      loaderId: frame.loaderId,
      sessionId: frame.sessionId,
      sessionRoot: frame.sessionRoot,
      frameSeq: frame.frameSeq,
      worldContextId: frame.worldContextId,
      installedScriptObjectId: frame.installedScriptObjectId
    })
  }

  private wrapSendError(method: string, error: unknown): BrowserCdpError {
    if (error instanceof BrowserCdpError) return error
    const message =
      error instanceof Error ? error.message : typeof error === 'string' ? error : String(error)
    return new BrowserCdpCommandError(method, message)
  }

  private handleMessage(message: CdpMessage): void {
    if (this.stateValue === 'disposed') return
    const method = message.method
    if (typeof method !== 'string' || method.length === 0) return
    const params =
      typeof message.params === 'object' && message.params !== null
        ? message.params
        : ({} as Record<string, unknown>)
    const sessionId =
      typeof message.sessionId === 'string' && message.sessionId.length > 0
        ? message.sessionId
        : undefined
    for (const entry of [...this.eventListeners]) {
      if (entry.method !== method) continue
      try {
        entry.listener(params, sessionId)
      } catch {
        /* listener errors must not block event handling */
      }
    }
    switch (method) {
      case 'Target.attachedToTarget':
        this.handleAttachedToTarget(params, sessionId)
        break
      case 'Target.detachedFromTarget':
        this.handleDetachedFromTarget(params)
        break
      case 'Page.frameAttached':
        this.handleFrameAttached(params, sessionId)
        break
      case 'Page.frameNavigated':
        this.handleFrameNavigated(params, sessionId)
        break
      case 'Page.frameDetached':
        this.handleFrameDetached(params, sessionId)
        break
      case 'Runtime.executionContextCreated':
        this.handleExecutionContextCreated(params, sessionId)
        break
      case 'Runtime.executionContextDestroyed':
        this.handleExecutionContextDestroyed(params, sessionId)
        break
      case 'Runtime.executionContextsCleared':
        this.handleExecutionContextsCleared(sessionId)
        break
      case 'Network.responseReceived':
        this.handleResponseReceived(params, sessionId)
        break
      case 'Page.domContentEventFired':
        break
      case 'Page.lifecycleEvent':
        this.handleLifecycleEvent(params)
        break
      case 'Page.navigatedWithinDocument':
        this.handleNavigatedWithinDocument(params)
        break
      case 'Page.frameRequestedNavigation':
        this.handleFrameRequestedNavigation(params)
        break
      case 'Page.javascriptDialogOpening':
        this.handleJavascriptDialogOpening(params, sessionId)
        break
      case 'Page.javascriptDialogClosed':
        this.handleJavascriptDialogClosed(params, sessionId)
        break
      case 'Network.requestWillBeSent':
        this.handleRequestWillBeSent(params, sessionId)
        break
      case 'Network.loadingFailed':
        this.handleLoadingFailed(params, sessionId)
        break
      case 'Network.loadingFinished':
        this.handleLoadingFinished(params, sessionId)
        break
      case 'Target.targetCrashed':
      case 'Inspector.targetCrashed':
        this.handleTargetCrashed(params, sessionId)
        break
      case 'Target.targetDestroyed':
        this.handleTargetDestroyed(params, sessionId)
        break
      case 'Page.downloadWillBegin':
        this.downloadEventSequenceValue += 1
        this.handleDownloadWillBegin(params, sessionId)
        break
      case 'Browser.downloadWillBegin':
        this.handleDownloadWillBegin(params, sessionId)
        break
      default:
        break
    }
    for (const waiter of [...this.eventWaiters]) {
      if (waiter.method !== method) continue
      if (waiter.sessionId !== sessionId) continue
      if (waiter.predicate !== undefined && !waiter.predicate(params)) continue
      waiter.resolve(params)
    }
  }

  private handleAttachedToTarget(
    params: Record<string, unknown>,
    parentSessionId: string | undefined
  ): void {
    const childSessionId = typeof params.sessionId === 'string' ? params.sessionId : ''
    if (childSessionId.length === 0) return
    const info =
      typeof params.targetInfo === 'object' && params.targetInfo !== null
        ? (params.targetInfo as Record<string, unknown>)
        : {}
    const targetId = typeof info.targetId === 'string' ? info.targetId : undefined
    const type = typeof info.type === 'string' ? info.type : undefined
    const url = typeof info.url === 'string' ? info.url : ''
    if (this.sessions.has(childSessionId)) return
    const node: SessionNode = {
      sessionId: childSessionId,
      parentSessionId,
      targetId,
      type,
      url
    }
    this.sessions.set(childSessionId, node)
    if (type !== 'iframe') {
      // Not a frame target: resume (if paused) and detach so it cannot interfere.
      void this.send('Runtime.runIfWaitingForDebugger', {}, { sessionId: childSessionId }).catch(
        () => undefined
      )
      void this.send(
        'Target.detachFromTarget',
        { sessionId: childSessionId },
        { sessionId: parentSessionId }
      ).catch(() => undefined)
      return
    }
    const initPromise = (async () => {
      if (params.waitingForDebugger === true) {
        await this.send('Runtime.runIfWaitingForDebugger', {}, { sessionId: childSessionId })
      }
      await this.send('Runtime.enable', {}, { sessionId: childSessionId })
      await this.send('Network.enable', {}, { sessionId: childSessionId })
      await this.send('Page.enable', {}, { sessionId: childSessionId })
      await this.send(
        'Page.setInterceptFileChooserDialog',
        { enabled: true },
        { sessionId: childSessionId }
      ).catch(() => {})
      await this.send(
        'Page.setLifecycleEventsEnabled',
        { enabled: true },
        { sessionId: childSessionId }
      )
      await this.send(
        'Target.setAutoAttach',
        { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
        { sessionId: childSessionId }
      )
      const tree = await this.send('Page.getFrameTree', {}, { sessionId: childSessionId })
      this.mergeFrameTree(tree, childSessionId)
    })()
      .catch(() => undefined)
      .finally(() => {
        this.pendingSessionInits.delete(initPromise)
      })
    node.initPromise = initPromise
    this.pendingSessionInits.add(initPromise)
  }

  private handleDetachedFromTarget(params: Record<string, unknown>): void {
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : undefined
    if (sessionId === undefined) return
    this.removeSession(sessionId)
  }

  private removeSession(sessionId: string): void {
    this.sessions.delete(sessionId)
    const removed = new Set<string>()
    for (const frame of this.framesMap.values()) {
      if (frame.sessionId === sessionId) {
        const subtree = new Set<string>()
        this.collectSubtreeIds(frame.frameId, subtree)
        for (const id of subtree) {
          if (this.swapPreservedFrames.has(id)) continue
          removed.add(id)
        }
      }
    }
    for (const frameId of removed) {
      this.clearPendingNavigation(frameId)
      this.completeMainFrameNavigation(frameId, '', true)
      this.framesMap.delete(frameId)
      this.defaultContextByFrame.delete(frameId)
      this.rejectFrameWaiters(frameId)
      this.rejectContextWaiters(frameId)
    }
    for (const [key, context] of [...this.contexts]) {
      if (context.sessionId === sessionId) this.contexts.delete(key)
    }
    this.dialogCounts.delete(sessionId)
    this.dialogTypes.delete(sessionId)
    for (const [requestId, requestSessionId] of [...this.requestSessionByRequestId]) {
      if (requestSessionId === sessionId) this.requestSessionByRequestId.delete(requestId)
    }
  }

  private mergeFrameTree(rawTree: unknown, sessionId: string | undefined): void {
    if (typeof rawTree !== 'object' || rawTree === null) return
    const root = (rawTree as { frameTree?: unknown }).frameTree
    if (typeof root !== 'object' || root === null) return
    const visit = (node: unknown, fallbackParent: string | null, isRoot: boolean): void => {
      if (typeof node !== 'object' || node === null) return
      const frameValue = (node as { frame?: unknown }).frame
      if (typeof frameValue !== 'object' || frameValue === null) return
      const frame = frameValue as Record<string, unknown>
      const frameId = typeof frame.id === 'string' ? frame.id : ''
      if (frameId.length === 0) return
      const parentFrameId =
        typeof frame.parentId === 'string' && frame.parentId.length > 0
          ? frame.parentId
          : fallbackParent
      this.upsertFrame({
        frameId,
        parentFrameId,
        url: typeof frame.url === 'string' ? frame.url : '',
        loaderId: typeof frame.loaderId === 'string' ? frame.loaderId : '',
        sessionId,
        sessionRoot: isRoot
      })
      const children = (node as { childFrames?: unknown }).childFrames
      if (Array.isArray(children)) {
        for (const child of children) visit(child, frameId, false)
      }
    }
    visit(root, null, true)
  }

  private upsertFrame(input: {
    frameId: string
    parentFrameId: string | null
    url: string
    loaderId: string
    sessionId: string | undefined
    sessionRoot?: boolean
  }): InternalFrame {
    const existing = this.framesMap.get(input.frameId)
    if (existing !== undefined) {
      existing.parentFrameId = input.parentFrameId ?? existing.parentFrameId
      if (input.url.length > 0) existing.url = input.url
      if (input.loaderId.length > 0) existing.loaderId = input.loaderId
      if (input.sessionId !== undefined) existing.sessionId = input.sessionId
      if (input.sessionRoot === true) existing.sessionRoot = true
      if (existing.parentFrameId === null) this.mainFrameIdValue = existing.frameId
      if (this.swapPreservedFrames.has(existing.frameId) && input.sessionId !== undefined) {
        this.swapPreservedFrames.delete(existing.frameId)
      }
      this.resolveFrameWaiters(existing)
      return existing
    }
    const isMain =
      input.parentFrameId === null &&
      input.sessionId === undefined &&
      (this.mainFrameIdValue === undefined || input.frameId === this.mainFrameIdValue)
    const frameSeq = this.allocator.allocate()
    const frame: InternalFrame = {
      frameId: input.frameId,
      parentFrameId: input.parentFrameId,
      url: input.url,
      loaderId: input.loaderId,
      sessionId: input.sessionId,
      sessionRoot: input.sessionRoot === true || isMain,
      frameSeq,
      worldContextId: null,
      installedScriptObjectId: null,
      worldGeneration: 0,
      utilityContextId: null,
      utilityScriptObjectId: null,
      utilityGeneration: 0,
      discoveryOrder: this.discoveryCounter++
    }
    this.framesMap.set(frame.frameId, frame)
    if (isMain) {
      this.mainFrameIdValue = frame.frameId
    }
    this.resolveFrameWaiters(frame)
    return frame
  }

  private handleFrameAttached(
    params: Record<string, unknown>,
    sessionId: string | undefined
  ): void {
    const frameId = typeof params.frameId === 'string' ? params.frameId : ''
    const parentFrameId = typeof params.parentFrameId === 'string' ? params.parentFrameId : null
    if (frameId.length === 0 || this.framesMap.has(frameId)) return
    this.upsertFrame({ frameId, parentFrameId, url: '', loaderId: '', sessionId })
  }

  private handleFrameNavigated(
    params: Record<string, unknown>,
    sessionId: string | undefined
  ): void {
    const frameValue = params.frame
    if (typeof frameValue !== 'object' || frameValue === null) return
    const frame = frameValue as Record<string, unknown>
    const frameId = typeof frame.id === 'string' ? frame.id : ''
    if (frameId.length === 0) return
    const navType =
      typeof params.type === 'string'
        ? params.type
        : typeof frame.type === 'string'
          ? frame.type
          : 'Navigation'
    const existing = this.framesMap.get(frameId)
    const parentFrameId =
      typeof frame.parentId === 'string' && frame.parentId.length > 0
        ? frame.parentId
        : existing !== undefined
          ? existing.parentFrameId
          : null
    const url = typeof frame.url === 'string' ? frame.url : (existing?.url ?? '')
    const loaderId = typeof frame.loaderId === 'string' ? frame.loaderId : ''
    const targetSession = sessionId === undefined ? undefined : this.sessions.get(sessionId)
    const isSessionRootTarget = sessionId !== undefined && targetSession?.targetId === frameId
    if (existing === undefined) {
      const isNewMain = parentFrameId === null && sessionId === undefined
      const created = this.upsertFrame({
        frameId,
        parentFrameId,
        url,
        loaderId,
        sessionId: sessionId ?? (isNewMain ? undefined : sessionId),
        sessionRoot: isNewMain || isSessionRootTarget
      })
      this.invalidateFrameAndDescendants(created.frameId)
      if (isNewMain) this.mainFrameIdValue = frameId
      this.recordFrameNavigation(frameId, created.loaderId, url, navType)
      if (navType === 'BackForwardCacheRestore') {
        this.markDomContentLoaded(frameId, created.loaderId)
      }
      const keepPending = this.commitPendingDocument(frameId, loaderId)
      if (keepPending) {
        this.invalidateFrameStallingEvaluations(
          frameId,
          new Error('Navigation interrupted the evaluation')
        )
      }
      if (parentFrameId === null && sessionId === undefined) {
        this.completeMainFrameNavigation(frameId, url, false)
      }
      return
    }
    const previousUrl = existing.url
    existing.parentFrameId = parentFrameId
    existing.url = url
    if (loaderId.length > 0) existing.loaderId = loaderId
    if (sessionId !== undefined) existing.sessionId = sessionId
    if (isSessionRootTarget) existing.sessionRoot = true
    const isMain = existing.parentFrameId === null && existing.sessionId === undefined
    if (isMain) {
      this.mainFrameIdValue = existing.frameId
      if (navType !== 'BackForwardCacheRestore') {
        existing.frameSeq = mainFrameSeqAfterCommit(
          this.allocator,
          existing.frameSeq,
          true,
          previousUrl.length > 0 ? previousUrl : undefined,
          false
        )
      }
      this.invalidateFrameAndDescendants(existing.frameId)
    } else {
      this.invalidateFrame(existing, true)
    }
    this.recordFrameNavigation(frameId, existing.loaderId, url, navType)
    if (navType === 'BackForwardCacheRestore') {
      this.markDomContentLoaded(frameId, existing.loaderId)
    }
    const keepPending = this.commitPendingDocument(frameId, loaderId)
    if (keepPending) {
      this.invalidateFrameStallingEvaluations(
        frameId,
        new Error('Navigation interrupted the evaluation')
      )
    }
    if (existing.parentFrameId === null && existing.sessionId === undefined) {
      this.completeMainFrameNavigation(existing.frameId, url, false)
    }
  }

  private handleFrameDetached(
    params: Record<string, unknown>,
    _sessionId: string | undefined
  ): void {
    const frameId = typeof params.frameId === 'string' ? params.frameId : ''
    if (frameId.length === 0) return
    const reason = typeof params.reason === 'string' ? params.reason : ''
    if (reason === 'swap') {
      const subtree = new Set<string>()
      this.collectSubtreeIds(frameId, subtree)
      for (const id of subtree) {
        const frame = this.framesMap.get(id)
        if (frame === undefined) continue
        this.invalidateFrame(frame, true)
        frame.sessionId = undefined
        frame.sessionRoot = false
        this.swapPreservedFrames.add(id)
      }
      return
    }
    const removed = new Set<string>()
    this.collectSubtreeIds(frameId, removed)
    for (const id of removed) {
      this.clearPendingNavigation(id)
      this.completeMainFrameNavigation(id, '', true)
      const removedFrame = this.framesMap.get(id)
      if (removedFrame?.sessionRoot === true && removedFrame.sessionId !== undefined) {
        this.dialogCounts.delete(removedFrame.sessionId)
        this.dialogTypes.delete(removedFrame.sessionId)
      }
      this.framesMap.delete(id)
      this.defaultContextByFrame.delete(id)
      this.swapPreservedFrames.delete(id)
      this.rejectFrameWaiters(id)
      this.rejectContextWaiters(id)
    }
    for (const [requestId, requestFrameId] of [...this.documentRequestFrames]) {
      if (removed.has(requestFrameId)) {
        this.documentRequestFrames.delete(requestId)
        this.requestSessionByRequestId.delete(requestId)
      }
    }
    if (frameId === this.mainFrameIdValue) this.mainFrameIdValue = undefined
  }

  private handleExecutionContextCreated(
    params: Record<string, unknown>,
    sessionId: string | undefined
  ): void {
    const context = params.context
    if (typeof context !== 'object' || context === null) return
    const record = context as Record<string, unknown>
    if (typeof record.id !== 'number') return
    const auxData =
      typeof record.auxData === 'object' && record.auxData !== null
        ? (record.auxData as Record<string, unknown>)
        : {}
    const frameId = typeof auxData.frameId === 'string' ? auxData.frameId : undefined
    const isDefault = auxData.isDefault === true
    const name = typeof record.name === 'string' ? record.name : ''
    this.contexts.set(contextKey(sessionId, record.id), {
      id: record.id,
      sessionId,
      frameId,
      isDefault,
      name
    })
    if (isDefault && frameId !== undefined) {
      this.defaultContextByFrame.set(frameId, record.id)
      const frame = this.framesMap.get(frameId)
      if (
        frame !== undefined &&
        frame.utilityContextId !== null &&
        frame.utilityContextId !== record.id
      ) {
        this.invalidateUtility(frame)
      }
      for (const waiter of [...this.contextWaiters]) {
        if (waiter.frameId !== frameId) continue
        this.contextWaiters.delete(waiter)
        waiter.resolve(record.id)
      }
    }
  }

  private handleExecutionContextDestroyed(
    params: Record<string, unknown>,
    sessionId: string | undefined
  ): void {
    const id = params.executionContextId
    if (typeof id !== 'number') return
    this.contexts.delete(contextKey(sessionId, id))
    for (const [frameId, contextId] of [...this.defaultContextByFrame]) {
      if (contextId !== id) continue
      const frame = this.framesMap.get(frameId)
      if (frame?.sessionId === sessionId) this.defaultContextByFrame.delete(frameId)
    }
    for (const frame of this.framesMap.values()) {
      if (frame.sessionId !== sessionId) continue
      if (frame.worldContextId === id) this.invalidateFrame(frame, false)
      if (frame.utilityContextId === id) this.invalidateUtility(frame)
    }
  }

  private handleExecutionContextsCleared(sessionId: string | undefined): void {
    for (const frame of this.framesMap.values()) {
      if (frame.sessionId === sessionId) this.invalidateFrame(frame, true)
    }
    for (const [key, context] of [...this.contexts]) {
      if (context.sessionId === sessionId) this.contexts.delete(key)
    }
  }

  private handleResponseReceived(
    params: Record<string, unknown>,
    sessionId: string | undefined
  ): void {
    if (params.type !== 'Document') return
    const frameId = typeof params.frameId === 'string' ? params.frameId : ''
    if (frameId.length === 0) return
    const loaderId = typeof params.loaderId === 'string' ? params.loaderId : ''
    const requestId = typeof params.requestId === 'string' ? params.requestId : ''
    const response =
      typeof params.response === 'object' && params.response !== null
        ? (params.response as Record<string, unknown>)
        : {}
    const url = typeof response.url === 'string' ? response.url : ''
    const status = typeof response.status === 'number' ? response.status : null
    const headers = normalizeHeaders(response.headers)
    this.documentResponseSequence += 1
    const stored: BrowserCdpDocumentResponse = {
      url,
      status,
      headers,
      loaderId,
      sequence: this.documentResponseSequence
    }
    this.documentResponses.set(frameId, stored)
    if (loaderId.length > 0) {
      this.documentResponsesByLoader.set(`${frameId}\u0000${loaderId}`, stored)
    }
    if (requestId.length > 0) this.maybeUpdateRequestSession(sessionId, requestId)
  }

  private handleLifecycleEvent(params: Record<string, unknown>): void {
    if (params.name !== 'DOMContentLoaded') return
    const frameId = typeof params.frameId === 'string' ? params.frameId : ''
    const loaderId = typeof params.loaderId === 'string' ? params.loaderId : ''
    if (frameId.length === 0) return
    this.markDomContentLoaded(frameId, loaderId)
  }

  private markDomContentLoaded(frameId: string, loaderId: string): void {
    this.domContentLoadedKeys.add(domContentKey(frameId, loaderId))
    for (const waiter of [...this.lifecycleWaiters]) {
      if (waiter.frameId !== frameId) continue
      if (waiter.loaderId.length > 0 && waiter.loaderId !== loaderId) continue
      waiter.resolve()
    }
  }

  private handleNavigatedWithinDocument(params: Record<string, unknown>): void {
    const frameId = typeof params.frameId === 'string' ? params.frameId : ''
    if (frameId.length === 0) return
    const url = typeof params.url === 'string' ? params.url : ''
    const frame = this.framesMap.get(frameId)
    if (frame !== undefined && url.length > 0) frame.url = url
    this.navigatedWithinSequence += 1
    this.navigatedWithins.set(frameId, {
      seq: this.navigatedWithinSequence,
      frameId,
      url
    })
    const pending = this.pendingNavigations.get(frameId)
    if (
      pending !== undefined &&
      pending.documentId === undefined &&
      pending.requestId === undefined
    ) {
      this.clearPendingNavigation(frameId)
    }
    if (frame !== undefined && frame.parentFrameId === null && frame.sessionId === undefined) {
      this.completeMainFrameNavigation(frameId, url, false)
    }
  }

  private invalidateFrameStallingEvaluations(frameId: string, error: Error): void {
    const set = this.stallingEvaluations.get(frameId)
    if (set === undefined) return
    for (const entry of [...set]) entry.reject(error)
  }

  private invalidateAllStallingEvaluations(error: Error): void {
    for (const frameId of [...this.stallingEvaluations.keys()]) {
      this.invalidateFrameStallingEvaluations(frameId, error)
    }
  }

  private clearPendingNavigation(frameId: string): void {
    this.pendingNavigations.delete(frameId)
    for (const [requestId, requestFrameId] of [...this.documentRequestFrames]) {
      if (requestFrameId === frameId) {
        this.documentRequestFrames.delete(requestId)
        this.requestSessionByRequestId.delete(requestId)
      }
    }
  }

  private commitPendingDocument(frameId: string, documentId: string): boolean {
    const pending = this.pendingNavigations.get(frameId)
    if (pending === undefined) return false
    if (pending.documentId === undefined) pending.documentId = documentId
    if (pending.documentId === documentId) {
      this.clearPendingNavigation(frameId)
      return false
    }
    return true
  }

  private frameAbortedNavigation(frameId: string, _errorText: string, documentId?: string): void {
    const pending = this.pendingNavigations.get(frameId)
    if (pending === undefined) return
    if (documentId !== undefined && pending.documentId !== documentId) return
    this.clearPendingNavigation(frameId)
    this.completeMainFrameNavigation(frameId, '', true)
  }

  private notifySignalBarriersOfNavigationRequest(frameId: string): void {
    const frame = this.framesMap.get(frameId)
    if (frame === undefined) return
    for (const barrier of [...this.signalBarriers]) {
      if (barrier.disposed || barrier.mainFrameId !== frameId) continue
      barrier.protectCount += 1
      barrier.pendingNavigationWaiters += 1
    }
  }

  private completeMainFrameNavigation(frameId: string, url: string, error: boolean): void {
    for (const barrier of [...this.signalBarriers]) {
      if (barrier.disposed || barrier.mainFrameId !== frameId) continue
      const waiters = barrier.pendingNavigationWaiters
      if (waiters <= 0) continue
      barrier.pendingNavigationWaiters = 0
      for (let index = 0; index < waiters; index += 1) {
        if (!error && barrier.onNavigation !== undefined && url.length > 0) {
          barrier.onNavigation(url)
        }
        if (barrier.settled) continue
        barrier.protectCount -= 1
        if (barrier.protectCount <= 0) barrier.resolve()
      }
    }
  }

  private handleFrameRequestedNavigation(params: Record<string, unknown>): void {
    const frameId = typeof params.frameId === 'string' ? params.frameId : ''
    if (frameId.length === 0) return
    const disposition = typeof params.disposition === 'string' ? params.disposition : 'currentTab'
    if (disposition !== 'currentTab') return
    this.frameNavigationRequested(frameId, undefined)
  }

  private frameNavigationRequested(frameId: string, documentId: string | undefined): void {
    if (!this.framesMap.has(frameId)) return
    this.notifySignalBarriersOfNavigationRequest(frameId)
    const pending = this.pendingNavigations.get(frameId)
    if (pending !== undefined && pending.documentId === documentId) return
    this.pendingNavigations.set(frameId, documentId === undefined ? {} : { documentId })
    this.invalidateFrameStallingEvaluations(
      frameId,
      new Error('Navigation interrupted the evaluation')
    )
  }

  private handleRequestWillBeSent(
    params: Record<string, unknown>,
    sessionId: string | undefined
  ): void {
    if (params.type !== 'Document') return
    const frameId = typeof params.frameId === 'string' ? params.frameId : ''
    const requestId = typeof params.requestId === 'string' ? params.requestId : ''
    const loaderId = typeof params.loaderId === 'string' ? params.loaderId : ''
    // coreBundle 36053-36054: only the navigation request (requestId === loaderId)
    if (
      frameId.length === 0 ||
      requestId.length === 0 ||
      loaderId.length === 0 ||
      requestId !== loaderId ||
      !this.framesMap.has(frameId)
    ) {
      return
    }
    const isRedirect =
      typeof params.redirectResponse === 'object' && params.redirectResponse !== null
    if (isRedirect) {
      this.documentRequestFrames.delete(requestId)
      this.requestSessionByRequestId.delete(requestId)
    }
    this.documentRequestFrames.set(requestId, frameId)
    this.requestSessionByRequestId.set(requestId, sessionId)
    const pending = this.pendingNavigations.get(frameId)
    if (
      !isRedirect &&
      pending !== undefined &&
      pending.documentId === loaderId &&
      pending.requestId === requestId
    ) {
      return
    }
    this.pendingNavigations.set(frameId, { documentId: loaderId, requestId })
    this.invalidateFrameStallingEvaluations(
      frameId,
      new Error('Navigation interrupted the evaluation')
    )
  }

  private maybeUpdateRequestSession(sessionId: string | undefined, requestId: string): void {
    if (sessionId === undefined || !this.documentRequestFrames.has(requestId)) return
    if (this.requestSessionByRequestId.get(requestId) !== sessionId) {
      this.requestSessionByRequestId.set(requestId, sessionId)
    }
  }

  private handleLoadingFailed(
    params: Record<string, unknown>,
    sessionId: string | undefined
  ): void {
    const requestId = typeof params.requestId === 'string' ? params.requestId : ''
    if (requestId.length === 0) return
    this.maybeUpdateRequestSession(sessionId, requestId)
    const frameId = this.documentRequestFrames.get(requestId)
    if (frameId === undefined) return
    this.documentRequestFrames.delete(requestId)
    this.requestSessionByRequestId.delete(requestId)
    const pending = this.pendingNavigations.get(frameId)
    if (pending === undefined) return
    if (pending.requestId !== requestId) return
    this.pendingNavigations.delete(frameId)
    this.completeMainFrameNavigation(frameId, '', true)
  }

  private handleLoadingFinished(
    params: Record<string, unknown>,
    sessionId: string | undefined
  ): void {
    const requestId = typeof params.requestId === 'string' ? params.requestId : ''
    if (requestId.length === 0) return
    this.maybeUpdateRequestSession(sessionId, requestId)
    this.documentRequestFrames.delete(requestId)
    this.requestSessionByRequestId.delete(requestId)
  }

  private handleDownloadWillBegin(
    _params: Record<string, unknown>,
    _sessionId: string | undefined
  ): void {
    // Chromium _onDownloadWillBegin (coreBundle 38234-38246) does not abort pending navigation.
  }

  private sessionTargetExists(sessionId: string | undefined): boolean {
    if (sessionId === undefined) return this.mainFrameIdValue !== undefined
    const node = this.sessions.get(sessionId)
    if (node === undefined) return false
    if (node.targetId === undefined) return false
    return this.framesMap.has(node.targetId)
  }

  private handleJavascriptDialogOpening(
    params: Record<string, unknown>,
    sessionId: string | undefined
  ): void {
    if (!this.sessionTargetExists(sessionId)) return
    const type = typeof params.type === 'string' ? params.type : ''
    this.dialogCounts.set(sessionId, (this.dialogCounts.get(sessionId) ?? 0) + 1)
    this.dialogTypes.set(sessionId, type)
    this.invalidateAllStallingEvaluations(new Error('JavaScript dialog interrupted evaluation'))
  }

  private handleJavascriptDialogClosed(
    params: Record<string, unknown>,
    sessionId: string | undefined
  ): void {
    const count = this.dialogCounts.get(sessionId) ?? 0
    if (count <= 0) return
    const type = this.dialogTypes.get(sessionId)
    if (count <= 1) {
      this.dialogCounts.delete(sessionId)
      this.dialogTypes.delete(sessionId)
    } else {
      this.dialogCounts.set(sessionId, count - 1)
    }
    if (sessionId === undefined && type === 'beforeunload' && params.result === false) {
      const mainId = this.mainFrameIdValue
      if (mainId !== undefined) {
        this.frameAbortedNavigation(mainId, 'navigation cancelled by beforeunload dialog')
      }
    }
  }

  private handleTargetCrashed(
    params: Record<string, unknown>,
    sessionId: string | undefined
  ): void {
    let targetSession = sessionId
    if (targetSession === undefined && typeof params.targetId === 'string') {
      const targetId = params.targetId
      for (const [id, node] of this.sessions) {
        if (node.targetId === targetId) {
          targetSession = id
          break
        }
      }
      if (targetSession === undefined) return
    }
    this.dialogCounts.delete(targetSession)
    this.dialogTypes.delete(targetSession)
  }

  private handleTargetDestroyed(
    params: Record<string, unknown>,
    sessionId: string | undefined
  ): void {
    let targetSession = sessionId
    if (targetSession === undefined && typeof params.targetId === 'string') {
      for (const [id, node] of this.sessions) {
        if (node.targetId === params.targetId) {
          targetSession = id
          break
        }
      }
      if (targetSession === undefined) return
    }
    this.dialogCounts.delete(targetSession)
    this.dialogTypes.delete(targetSession)
  }

  private recordFrameNavigation(
    frameId: string,
    loaderId: string,
    url: string,
    type: string
  ): void {
    this.frameNavigationSequence += 1
    this.frameNavigations.set(frameId, {
      seq: this.frameNavigationSequence,
      frameId,
      loaderId,
      url,
      type
    })
  }

  private resolveFrameWaiters(frame: InternalFrame): void {
    const publicFrame = this.publicFrame(frame)
    for (const waiter of [...this.frameWaiters]) {
      if (waiter.frameId !== frame.frameId) continue
      this.frameWaiters.delete(waiter)
      waiter.resolve(publicFrame)
    }
  }

  private rejectFrameWaiters(frameId: string, error?: BrowserCdpError): void {
    const rejection = error ?? new BrowserCdpCommandError('Page.frameDetached', 'frame detached')
    for (const waiter of [...this.frameWaiters]) {
      if (waiter.frameId !== frameId) continue
      this.frameWaiters.delete(waiter)
      waiter.reject(rejection)
    }
  }

  private rejectContextWaiters(frameId: string, error?: BrowserCdpError): void {
    const rejection = error ?? new BrowserCdpCommandError('Page.frameDetached', 'frame detached')
    for (const waiter of [...this.contextWaiters]) {
      if (waiter.frameId !== frameId) continue
      this.contextWaiters.delete(waiter)
      waiter.reject(rejection)
    }
  }

  private invalidateFrame(frame: InternalFrame, clearDefaultContext: boolean): void {
    if (frame.worldContextId !== null) {
      this.contexts.delete(contextKey(frame.sessionId, frame.worldContextId))
      frame.worldContextId = null
    }
    frame.installedScriptObjectId = null
    frame.worldPromise = undefined
    frame.worldGeneration += 1
    if (clearDefaultContext) {
      this.defaultContextByFrame.delete(frame.frameId)
      this.invalidateUtility(frame)
    }
  }

  private invalidateUtility(frame: InternalFrame): void {
    if (frame.utilityContextId !== null) {
      this.contexts.delete(contextKey(frame.sessionId, frame.utilityContextId))
      frame.utilityContextId = null
    }
    frame.utilityScriptObjectId = null
    frame.utilityPromise = undefined
    frame.utilityGeneration += 1
  }

  private invalidateFrameAndDescendants(rootFrameId: string): void {
    const ids = new Set<string>()
    this.collectSubtreeIds(rootFrameId, ids)
    for (const id of ids) {
      const frame = this.framesMap.get(id)
      if (frame !== undefined) this.invalidateFrame(frame, true)
    }
  }

  private collectSubtreeIds(rootFrameId: string, out: Set<string>): void {
    out.add(rootFrameId)
    let grew = true
    while (grew) {
      grew = false
      for (const frame of this.framesMap.values()) {
        if (out.has(frame.frameId)) continue
        if (frame.parentFrameId !== null && out.has(frame.parentFrameId)) {
          out.add(frame.frameId)
          grew = true
        }
      }
    }
  }
}

/**
 * Thin Electron adapter over `webContents.debugger` (not tested in B5a).
 * Electron emits `('message', event, method, params, sessionId)`; flat sessions pass sessionId
 * as the third `sendCommand` argument.
 */
export type ElectronDebuggerLike = {
  isAttached(): boolean
  attach(protocolVersion?: string): void
  detach(): void
  sendCommand(
    method: string,
    commandParams?: Record<string, unknown>,
    sessionId?: string
  ): Promise<unknown>
  on(
    event: 'message',
    listener: (
      event: unknown,
      method: string,
      params?: Record<string, unknown>,
      sessionId?: string
    ) => void
  ): unknown
  removeListener?(
    event: 'message',
    listener: (
      event: unknown,
      method: string,
      params?: Record<string, unknown>,
      sessionId?: string
    ) => void
  ): unknown
}

export function createElectronDebuggerTransport(
  debuggerLike: ElectronDebuggerLike,
  options: { attach?: boolean } = {}
): CdpTransport {
  if (options.attach !== false && !debuggerLike.isAttached()) debuggerLike.attach()
  return {
    send: (method, params = {}, sessionId) =>
      sessionId === undefined
        ? debuggerLike.sendCommand(method, params)
        : debuggerLike.sendCommand(method, params, sessionId),
    subscribe: (listener) => {
      const onMessage = (
        _event: unknown,
        method: string,
        params?: Record<string, unknown>,
        sessionId?: string
      ): void => {
        listener({
          method,
          ...(params === undefined ? {} : { params }),
          ...(sessionId === undefined ? {} : { sessionId })
        })
      }
      debuggerLike.on('message', onMessage)
      return () => {
        debuggerLike.removeListener?.('message', onMessage)
      }
    }
  }
}
