/** MAIN-process worker_threads pool implementing CpuOffload. */
import { Worker } from 'node:worker_threads'
import { CpuOffloadError, type CpuOffload, type CpuTask } from './agentThreadBrowserCpuOffload'
import { decodeValueChunked, encodeValueChunked } from './agentThreadBrowserCpuCodec'
import { ActionFailedError, ActionSpecError } from './agentThreadBrowserErrors'
import { UnknownRefError } from './agentThreadBrowserSnapshot'
import { TaskCancelledError } from './agentThreadBrowserTasks'

const CLOSED_MSG = 'CPU offload is closed'
const SPAWN_MSG = 'CPU offload worker failed to start'
const POST_MSG = 'CPU offload failed to send task'
const CRASH_MSG = 'CPU worker crashed'
type Slot = {
  worker: Worker
  idle: ReturnType<typeof setTimeout> | null
  busy: boolean
  dead: boolean
}
type Pending = {
  id: number
  task: CpuTask
  resolve: (v: unknown) => void
  reject: (e: unknown) => void
  signal?: AbortSignal
  onAbort?: () => void
  worker: Worker | null
  schedule: (fn: () => void) => void
  cancelled: boolean
}
export type DownscaleDelegate = (
  data: Uint8Array,
  maxBytes: number,
  options?: { signal?: AbortSignal }
) => Promise<Uint8Array | null>
export type NodeCpuOffloadOptions = {
  workerScript: string
  poolSize?: number
  idleMs?: number
  testHooks?: boolean
  schedule?: (fn: () => void) => void
  resourceLimits?: { maxOldGenerationSizeMb?: number; maxYoungGenerationSizeMb?: number }
  downscaleDelegate: DownscaleDelegate
}
const mapError = (
  kind: string | undefined,
  message: string,
  fields?: { detail?: string; ref?: string }
): Error => {
  if (kind === 'ActionFailedError') return new ActionFailedError(message)
  if (kind === 'ActionSpecError') return new ActionSpecError(message)
  if (kind === 'UnknownRefError') {
    const e = new UnknownRefError(fields?.ref ?? '')
    e.message = message
    if (fields?.ref !== undefined) (e as { ref: string }).ref = fields.ref
    return e
  }
  if (kind === 'TypeError') return new TypeError(message)
  if (kind === 'RangeError') return new RangeError(message)
  if (kind === 'Error') return new Error(message)
  return new CpuOffloadError('CPU worker task failed')
}
export class NodeWorkerCpuOffload implements CpuOffload {
  private readonly poolSize: number
  private readonly idleMs: number
  private readonly workerScript: string
  private readonly testHooks: boolean
  private readonly schedule: (fn: () => void) => void
  private readonly limits: { maxOldGenerationSizeMb?: number; maxYoungGenerationSizeMb?: number }
  private readonly downscaleDelegate: DownscaleDelegate
  private readonly workers: Slot[] = []
  private readonly queue: Pending[] = []
  private readonly pending = new Map<number, Pending>()
  private nextId = 1
  private closed = false
  constructor(options: NodeCpuOffloadOptions) {
    this.poolSize = options.poolSize ?? 2
    this.idleMs = options.idleMs ?? 60_000
    this.workerScript = options.workerScript
    this.testHooks = options.testHooks === true
    this.schedule = options.schedule ?? ((fn) => setImmediate(fn))
    this.limits = options.resourceLimits ?? { maxOldGenerationSizeMb: 1024 }
    this.downscaleDelegate = options.downscaleDelegate
  }
  get workerCount(): number {
    return this.workers.length
  }
  get pendingRunCount(): number {
    return this.pending.size + this.queue.length
  }
  async run<T>(
    task: CpuTask,
    options: { signal?: AbortSignal; schedule?: (fn: () => void) => void } = {}
  ): Promise<T> {
    if (this.closed) throw new CpuOffloadError(CLOSED_MSG)
    if (options.signal?.aborted) throw options.signal.reason ?? new TaskCancelledError()
    return await new Promise<T>((resolve, reject) => {
      const p: Pending = {
        id: this.nextId++,
        task,
        resolve: resolve as (v: unknown) => void,
        reject,
        signal: options.signal,
        worker: null,
        schedule: options.schedule ?? this.schedule,
        cancelled: false
      }
      p.onAbort = (): void => {
        if (p.worker !== null) {
          p.cancelled = true
          p.reject(p.signal?.reason ?? new TaskCancelledError())
          p.resolve = () => undefined
          p.reject = () => undefined
          const slot = this.workers.find((w) => w.worker === p.worker)
          if (slot !== undefined) {
            this.workers.splice(this.workers.indexOf(slot), 1)
            slot.dead = true
            slot.busy = false
            if (slot.idle !== null) clearTimeout(slot.idle)
            void slot.worker
              .terminate()
              .catch(() => undefined)
              .finally(() =>
                this.schedule(() => {
                  this.pending.delete(p.id)
                  this.dispatch()
                })
              )
          }
        } else {
          const i = this.queue.indexOf(p)
          if (i >= 0) this.queue.splice(i, 1)
          p.reject(p.signal?.reason ?? new TaskCancelledError())
        }
      }
      options.signal?.addEventListener('abort', p.onAbort, { once: true })
      this.queue.push(p)
      this.dispatch()
    })
  }
  private spawn(): Slot {
    const worker = new Worker(this.workerScript, {
      workerData: { testHooks: this.testHooks },
      resourceLimits: { maxOldGenerationSizeMb: 1024, ...this.limits }
    })
    const slot: Slot = { worker, idle: null, busy: false, dead: false }
    worker.on(
      'message',
      (msg: {
        id: number
        ok: boolean
        value?: unknown
        error?: string
        plain?: boolean
        errorKind?: string
      }) => {
        const p = this.pending.get(msg.id)
        if (p === undefined) return
        p.schedule(() => {
          void this.finishMessage(slot, p, msg)
        })
      }
    )
    const fail = (): void => {
      if (slot.dead) return
      slot.dead = true
      const idx = this.workers.indexOf(slot)
      if (idx >= 0) this.workers.splice(idx, 1)
      if (slot.idle !== null) clearTimeout(slot.idle)
      for (const [id, p] of [...this.pending]) {
        if (p.worker === worker) {
          this.pending.delete(id)
          if (!p.cancelled) p.reject(new CpuOffloadError(CRASH_MSG))
          if (p.signal !== undefined) p.signal.removeEventListener('abort', p.onAbort!)
        }
      }
      void worker.terminate().catch(() => undefined)
      if (!this.closed) this.schedule(() => this.dispatch())
    }
    worker.on('error', fail)
    worker.on('messageerror', fail)
    worker.on('exit', () => fail())
    worker.unref()
    this.workers.push(slot)
    return slot
  }
  private async finishMessage(
    slot: Slot,
    p: Pending,
    msg: {
      id: number
      ok: boolean
      value?: unknown
      error?: string
      plain?: boolean
      errorKind?: string
      fields?: { detail?: string; ref?: string }
    }
  ): Promise<void> {
    try {
      if (slot.dead || this.pending.get(msg.id) !== p) return
      let value: unknown = msg.value
      if (msg.ok && !msg.plain)
        value = await decodeValueChunked(msg.value, {
          schedule: p.schedule,
          signal: p.signal,
          shouldStop: () =>
            this.closed || slot.dead || p.cancelled || this.pending.get(msg.id) !== p
        })
      if (p.cancelled || this.pending.get(msg.id) !== p) return
      this.pending.delete(msg.id)
      p.worker = null
      slot.busy = false
      if (p.signal !== undefined) p.signal.removeEventListener('abort', p.onAbort!)
      if (msg.ok) p.resolve(value)
      else {
        const mapped = mapError(msg.errorKind, msg.error ?? 'CPU worker task failed', msg.fields)
        if (msg.fields?.detail !== undefined)
          (mapped as { detail?: string }).detail = msg.fields.detail
        if (msg.fields?.ref !== undefined) (mapped as { ref?: string }).ref = msg.fields.ref
        p.reject(mapped)
      }
      this.scheduleIdle(slot)
      this.dispatch()
    } catch (error) {
      if (this.pending.get(msg.id) === p) {
        this.pending.delete(msg.id)
        p.worker = null
        slot.busy = false
        if (p.signal !== undefined) p.signal.removeEventListener('abort', p.onAbort!)
        if (!p.cancelled) p.reject(error)
        this.scheduleIdle(slot)
        this.dispatch()
      }
    }
  }
  private scheduleIdle(slot: Slot): void {
    if (slot.dead || this.closed) return
    if (slot.idle !== null) clearTimeout(slot.idle)
    const timer = setTimeout(() => {
      const i = this.workers.indexOf(slot)
      if (i >= 0 && !slot.busy && this.queue.length === 0) {
        this.workers.splice(i, 1)
        slot.dead = true
        void slot.worker.terminate().catch(() => undefined)
      } else if (i >= 0 && !slot.busy) this.scheduleIdle(slot)
    }, this.idleMs)
    timer.unref()
    slot.idle = timer
  }
  private dispatch(): void {
    if (this.closed) return
    while (this.queue.length > 0) {
      const p = this.queue.shift()!
      if (p.cancelled) continue
      let slot: Slot | undefined
      try {
        slot = this.workers.find((w) => !w.busy && !w.dead)
        if (slot === undefined && this.workers.length < this.poolSize) slot = this.spawn()
      } catch {
        if (p.signal !== undefined) p.signal.removeEventListener('abort', p.onAbort!)
        p.reject(new CpuOffloadError(SPAWN_MSG))
        continue
      }
      if (slot === undefined) {
        this.queue.unshift(p)
        return
      }
      p.worker = slot.worker
      slot.busy = true
      if (slot.idle !== null) {
        clearTimeout(slot.idle)
        slot.idle = null
      }
      this.pending.set(p.id, p)
      const chosen = slot
      p.schedule(() => {
        void this.sendTask(chosen, p)
      })
    }
  }
  private async sendTask(slot: Slot, p: Pending): Promise<void> {
    try {
      if (this.closed || this.pending.get(p.id) !== p || p.cancelled) return
      const payload = await encodeValueChunked(p.task.payload, {
        schedule: p.schedule,
        signal: p.signal
      })
      if (this.closed || this.pending.get(p.id) !== p || p.cancelled) return
      try {
        slot.worker.postMessage({ id: p.id, kind: p.task.kind, payload })
      } catch {
        this.pending.delete(p.id)
        p.worker = null
        slot.busy = false
        if (p.signal !== undefined) p.signal.removeEventListener('abort', p.onAbort!)
        p.reject(new CpuOffloadError(POST_MSG))
        this.scheduleIdle(slot)
        this.dispatch()
      }
    } catch (error) {
      if (this.pending.get(p.id) === p) {
        this.pending.delete(p.id)
        p.worker = null
        slot.busy = false
        if (p.signal !== undefined) p.signal.removeEventListener('abort', p.onAbort!)
        if (!p.cancelled) p.reject(error)
        this.scheduleIdle(slot)
        this.dispatch()
      }
    }
  }
  async downscale(
    data: Uint8Array,
    maxBytes: number,
    options: { signal?: AbortSignal } = {}
  ): Promise<Uint8Array | null> {
    const result = await this.downscaleDelegate(data, maxBytes, options)
    if (result === null) return null
    if (!(result instanceof Uint8Array) || result.length > maxBytes)
      throw new CpuOffloadError(
        'downscale delegate must return null or a Uint8Array within maxBytes'
      )
    return result
  }
  async terminate(): Promise<void> {
    if (this.closed) return
    this.closed = true
    const slots = [...this.workers]
    this.workers.length = 0
    for (const slot of slots) {
      slot.dead = true
      slot.busy = false
      if (slot.idle !== null) clearTimeout(slot.idle)
    }
    for (const p of [...this.queue, ...this.pending.values()]) {
      p.cancelled = true
      if (p.signal !== undefined && p.onAbort !== undefined)
        p.signal.removeEventListener('abort', p.onAbort)
      p.reject(new CpuOffloadError(CLOSED_MSG))
      p.resolve = () => undefined
      p.reject = () => undefined
    }
    this.queue.length = 0
    this.pending.clear()
    await Promise.all(slots.map((s) => s.worker.terminate().catch(() => undefined)))
  }
}
