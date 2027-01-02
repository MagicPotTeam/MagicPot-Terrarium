import { spawn } from 'node:child_process'
import { statSync } from 'node:fs'
import path from 'node:path'
import {
  isPackagedElectronApp,
  resolveWindowsCommandJobHelper
} from '../magicAgentPlatform2/toolHost/windowsJobObjectConfinement'
import { encodeRustHostFrame, RustHostFrameDecoder, RustHostFrameError } from './frames'
import {
  RUST_HOST_PROTOCOL,
  RustHostLostError,
  RustHostMethodError,
  RustHostUnavailableError,
  type RustHostErrorDetail,
  type RustHostIoErrorDetail,
  type RustHostThrownErrorDetail
} from './types'

/** Fixed program name, as scripts/build-magicpot-host.mjs publishes it. */
export const RUST_HOST_PROGRAM_NAME =
  process.platform === 'win32' ? 'magicpot-host.exe' : 'magicpot-host'
const PROGRAM_DIRECTORY = 'magicpot-host'
const MAX_ID = Number.MAX_SAFE_INTEGER

/**
 * From the spawn, how long a request waits for the hello. Past it the request is answered
 * `starting` and the TypeScript implementation does it; the process goes on starting and serves
 * what comes after its hello. Counted once from the spawn, not per request.
 */
export const RUST_HOST_START_WAIT_MS = 2_000
/**
 * No correct hello within this time from the spawn: the start counts as failed, the process is
 * killed and it is a fault of the host. A slow machine is given this long; only a process that
 * says nothing at all for half a minute is given up on.
 */
export const RUST_HOST_HELLO_TIMEOUT_MS = 30_000
/** While a request waits, the process is pinged this often. */
export const RUST_HOST_PING_INTERVAL_MS = 10_000
/**
 * No frame at all for this long while a request waits (counted in pings, with one more turn of
 * the event loop after the last): the process is killed.
 */
export const RUST_HOST_SILENCE_LIMIT_MS = 30_000
const SILENT_TICKS = Math.round(RUST_HOST_SILENCE_LIMIT_MS / RUST_HOST_PING_INTERVAL_MS)
/** On close, stdin ends and the process this long to finish what it accepted before it is killed. */
export const RUST_HOST_CLOSE_GRACE_MS = 7_000

/**
 * The installed program next to the executable, and in a development checkout the one built into
 * the repository. A packaged app never looks in its start directory (see windowsJobObjectConfinement).
 */
export function rustHostProgramCandidates(packaged: boolean): string[] {
  return [
    path.join(path.dirname(process.execPath), 'bin', PROGRAM_DIRECTORY, RUST_HOST_PROGRAM_NAME),
    ...(packaged
      ? []
      : [
          path.join(
            process.cwd(),
            'packages',
            'runtime-assets',
            'resources',
            'bin',
            PROGRAM_DIRECTORY,
            RUST_HOST_PROGRAM_NAME
          )
        ])
  ]
}

/** A fixed allowlist: the program reads no variable, but Windows needs its own roots. */
export function rustHostEnvironment(
  source: NodeJS.ProcessEnv = process.env
): Record<string, string> {
  const env: Record<string, string> = { LANG: 'C' }
  for (const key of ['SystemRoot', 'WINDIR']) {
    if (source[key]) env[key] = source[key]!
  }
  return env
}

export type RustHostChild = {
  kill(): boolean
  stdin: NodeJS.WritableStream
  stdout: NodeJS.ReadableStream | null
  stderr: NodeJS.ReadableStream | null
  on(event: 'spawn', listener: () => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
  on(event: 'close', listener: (code: number | null, signal: string | null) => void): unknown
  removeListener(event: 'spawn', listener: () => void): unknown
  removeListener(event: 'error', listener: (error: Error) => void): unknown
  removeListener(
    event: 'close',
    listener: (code: number | null, signal: string | null) => void
  ): unknown
}

export type RustHostSpawnOptions = Readonly<{
  env: Record<string, string>
  stdio: ['pipe', 'pipe', 'pipe']
  windowsHide: true
  cwd: string
  shell: false
}>

export type RustHostSpawn = (
  program: string,
  args: readonly string[],
  options: RustHostSpawnOptions
) => RustHostChild

/** The timers a process life is measured with; the default never reads an environment variable. */
export type RustHostTimers = Readonly<{
  setTimeout(callback: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
  setImmediate(callback: () => void): unknown
  now(): number
}>

const unref = (handle: unknown): unknown => {
  ;(handle as { unref?: () => void } | null | undefined)?.unref?.()
  return handle
}

/** The real timers. Exported for their test only. */
export const defaultTimers: RustHostTimers = {
  // The child's pipes keep the event loop alive while it runs; the timers need not.
  setTimeout: (callback, ms) => unref(setTimeout(callback, ms)),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  // Not unref'd: an idle event loop does not wake up for such an immediate, it would run only when
  // something else happens, and a request to a hung process could wait for ever.
  setImmediate: (callback) => setImmediate(callback),
  now: () => Date.now()
}

export type RustHostLostCause =
  /** It ended by itself: a crash, a panic, a kill by someone else. */
  | 'exit'
  /** What it wrote was not a valid frame sequence; it was killed. */
  | 'protocol'
  /** No frame for RUST_HOST_SILENCE_LIMIT_MS while a request waited; it was killed. */
  | 'unresponsive'

/** Lifecycle facts of one process. Never a path, a name or a request. */
export type RustHostProcessEvent =
  | Readonly<{ type: 'started'; version: string; methodCount: number }>
  | Readonly<{
      type: 'start-failed'
      /** `not-verified`: a program file is there but its SHA-256 manifest is missing, malformed or
       * does not match. Refused as `not-found` is; only this event and the log tell it apart. */
      reason: 'not-found' | 'not-started' | 'not-verified'
    }>
  | Readonly<{
      type: 'lost'
      cause: RustHostLostCause
      exitCode: number | null
      signal: string | null
      /** Requests that had been sent and are answered with RustHostLostError. */
      pending: number
      stderrBytes: number
    }>
  | Readonly<{
      type: 'closed'
      exitCode: number | null
      signal: string | null
      /** Requests still unanswered when the grace period ran out. */
      pending: number
      stderrBytes: number
    }>
  | Readonly<{ type: 'answered' }>

export type RustHostProcessOptions = {
  /** Fixed candidates of the verified program; the default never depends on an environment variable. */
  candidates?: () => readonly string[]
  isPackaged?: () => boolean
  spawn?: RustHostSpawn
  timers?: RustHostTimers
  /** Observes the life of the process. Carries lifecycle facts only. */
  report?: (event: RustHostProcessEvent) => void
}

type Pending = {
  onPart?: (value: unknown) => void
  resolve: (value: unknown) => void
  reject: (error: unknown) => void
  /** The first exception thrown by `onPart`; the answer is rejected with it once it ends. */
  failure?: unknown
}

const defaultSpawn: RustHostSpawn = (program, args, options) =>
  spawn(program, args, options) as unknown as RustHostChild

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const isId = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
/** Any integer, negative ones included: the errno of zlib errors is negative. */
const isInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value)

function helloOf(value: unknown): { version: string; methods: readonly string[] } | undefined {
  if (!isRecord(value) || value.t !== 'hello' || value.protocol !== RUST_HOST_PROTOCOL)
    return undefined
  const { version, methods } = value
  if (typeof version !== 'string') return undefined
  if (!Array.isArray(methods) || !methods.every((method) => typeof method === 'string'))
    return undefined
  return { version, methods }
}

/** The error of an `error` frame, or undefined when it is not one of the agreed shapes. */
function errorDetailOf(value: unknown): RustHostErrorDetail | undefined {
  if (!isRecord(value)) return undefined
  const message = typeof value.message === 'string' ? value.message : undefined
  switch (value.kind) {
    case 'io': {
      if (typeof value.code !== 'string' || typeof value.syscall !== 'string') return undefined
      if (typeof value.path !== 'string') return undefined
      if ('dest' in value && typeof value.dest !== 'string') return undefined
      const detail: RustHostIoErrorDetail = {
        kind: 'io',
        code: value.code,
        syscall: value.syscall,
        path: value.path
      }
      return typeof value.dest === 'string' ? { ...detail, dest: value.dest } : detail
    }
    case 'message':
      return message === undefined ? undefined : { kind: 'message', message }
    case 'thrown': {
      // As strict as the other kinds: a wrong shape is a bad frame, not an answer.
      if (message === undefined) return undefined
      if ('name' in value && typeof value.name !== 'string') return undefined
      if ('code' in value && typeof value.code !== 'string') return undefined
      if ('errno' in value && !isInteger(value.errno)) return undefined
      return {
        kind: 'thrown',
        message,
        ...(typeof value.name === 'string' ? { name: value.name } : {}),
        ...(typeof value.code === 'string' ? { code: value.code } : {}),
        ...(isInteger(value.errno) ? { errno: value.errno } : {})
      }
    }
    case 'unsupported':
      return message === undefined ? undefined : { kind: 'unsupported', message }
    case 'bad-request':
      return message === undefined ? undefined : { kind: 'bad-request', message }
    case 'too-large':
      return { kind: 'too-large' }
    default:
      return undefined
  }
}

/**
 * One life of the resident process: verified program, start, hello, requests and their answers,
 * parts in order, pings, how its end is told, and closing it. Every Promise of a request settles
 * only after the process is really gone when it ends: nothing is still writing by then.
 */
export class RustHostProcess {
  private readonly timers: RustHostTimers
  private readonly spawnProcess: RustHostSpawn
  private readonly decoder = new RustHostFrameDecoder()
  private readonly pending = new Map<number, Pending>()
  private readonly pings = new Set<number>()
  private nextId = 1
  private state: 'idle' | 'starting' | 'running' | 'ending' | 'closing' | 'closed' = 'idle'
  private child: RustHostChild | undefined
  private spawned = false
  private hello: { version: string; methods: readonly string[] } | undefined
  private readonly handles: {
    hello?: unknown
    wait?: unknown
    ping?: unknown
    close?: unknown
  } = {}
  /** Pings in a row that saw no frame from the process since the previous one. */
  private silentTicks = 0
  private frameSinceTick = false
  /** Whether the 10 s clock is running for what waits now; the count starts with it. */
  private livenessOn = false
  private exitCode: number | null = null
  private signal: string | null = null
  private lostCause: RustHostLostCause = 'exit'
  private startFailure: 'not-found' | 'not-started' | 'not-verified' = 'not-started'
  private closeRequested = false
  private stderrBytes = 0
  private readonly exitedPromise: Promise<void>
  private confirmExit!: () => void
  private startPromise: Promise<void> = Promise.resolve()
  private resolveStart: (() => void) | undefined
  private rejectStart: ((error: RustHostUnavailableError) => void) | undefined
  /** Settles with the hello, or with the failure of the start; never with `starting`. */
  private readonly helloPromise: Promise<void>
  private resolveHello: (() => void) | undefined
  private rejectHello: ((error: RustHostUnavailableError) => void) | undefined

  constructor(private readonly options: RustHostProcessOptions = {}) {
    this.timers = options.timers ?? defaultTimers
    this.spawnProcess = options.spawn ?? defaultSpawn
    this.exitedPromise = new Promise((resolve) => {
      this.confirmExit = resolve
    })
    this.helloPromise = new Promise<void>((resolve, reject) => {
      this.resolveHello = resolve
      this.rejectHello = reject
    })
    // A failure of the start is reported to whoever waits for it; nobody has to.
    this.helloPromise.catch(() => undefined)
  }

  /** Resolves when the process is really gone ('close'), however it went. */
  get exited(): Promise<void> {
    return this.exitedPromise
  }

  get isRunning(): boolean {
    return this.state === 'running'
  }

  /** Spawned, and the hello not here yet: it may still come. */
  get isStarting(): boolean {
    return this.state === 'starting'
  }

  /**
   * The hello, however long it takes, or the failure of the start ('not-found', 'not-started').
   * For a caller that must not be answered `starting`, as the tests of the real program.
   */
  waitForHello(): Promise<void> {
    return this.helloPromise
  }

  /** The hello of this process; undefined before it. */
  get helloInfo(): Readonly<{ version: string; methods: readonly string[] }> | undefined {
    return this.hello
  }

  /**
   * Verifies the program, starts it and waits for a correct hello. Resolves once requests can be
   * sent; rejects with RustHostUnavailableError when nothing can ('not-found' or 'not-started'),
   * and with 'starting' when the hello did not come within RUST_HOST_START_WAIT_MS of the spawn:
   * then the process goes on starting, and isRunning tells when it is up.
   */
  start(): Promise<void> {
    if (this.state !== 'idle')
      return Promise.reject(new Error('The Rust host process was already started'))
    this.state = 'starting'
    this.startPromise = new Promise<void>((resolve, reject) => {
      this.resolveStart = resolve
      this.rejectStart = reject
    })
    const found = this.findProgram()
    if (!('program' in found)) {
      this.startFailure = found.failure
      this.settleClosed()
      return this.startPromise
    }
    try {
      this.child = this.spawnProcess(found.program, [], {
        env: rustHostEnvironment(),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        cwd: path.dirname(found.program),
        shell: false
      })
    } catch {
      this.failStart()
      return this.startPromise
    }
    const child = this.child
    child.on('spawn', this.onSpawn)
    child.on('error', this.onError)
    // 'close' follows 'exit' once stdout is drained, so no answer is lost behind the end.
    child.on('close', this.onClose)
    // A process that ended before reading breaks the pipe; its end decides every request.
    child.stdin.on('error', () => {})
    // The same for what it writes: without a listener the error would be an uncaught exception of
    // the main process. The real outcome is told by 'close'.
    child.stdout?.on('error', () => {})
    child.stderr?.on('error', () => {})
    if (child.stdout) child.stdout.on('data', this.onData)
    if (child.stderr) child.stderr.on('data', this.onStderr)
    this.handles.hello = this.timers.setTimeout(this.onHelloTimeout, RUST_HOST_HELLO_TIMEOUT_MS)
    this.handles.wait = this.timers.setTimeout(this.onWaitTimeout, RUST_HOST_START_WAIT_MS)
    return this.startPromise
  }

  /**
   * Sends one request. Resolves with the `done` value after every part reached `onPart` in order.
   * Rejects with RustHostUnavailableError when nothing was sent, RustHostMethodError when the
   * process answered with an error, RustHostLostError when it ended without an answer (told only
   * after 'close'), and with the exception of `onPart` when it threw.
   */
  call(
    method: string,
    params: Readonly<Record<string, unknown>>,
    onPart?: (value: unknown) => void
  ): Promise<unknown> {
    if (this.state !== 'running' || !this.child) {
      return Promise.reject(
        new RustHostUnavailableError(this.state === 'closing' ? 'closing' : 'not-started')
      )
    }
    const id = this.takeId()
    if (id === undefined)
      return Promise.reject(new Error('The Rust host request ids are exhausted'))
    let frame: Buffer
    try {
      frame = encodeRustHostFrame({ t: 'req', id, method, params })
    } catch (error) {
      return Promise.reject(
        error instanceof RustHostFrameError && error.fault === 'too-large'
          ? new RustHostUnavailableError('request-too-large')
          : error
      )
    }
    return new Promise((resolve, reject) => {
      this.pending.set(id, { onPart, resolve, reject })
      this.write(frame)
      // Requests do not move the clock of the process: only its own frames do.
      this.syncLiveness()
    })
  }

  /**
   * Ends stdin so the process finishes what it accepted and exits, kills it when it has not
   * within `graceMs`, and resolves once it is really gone. Requests still unanswered then are
   * rejected with RustHostLostError. Idempotent.
   */
  async close(graceMs: number = RUST_HOST_CLOSE_GRACE_MS): Promise<void> {
    if (this.state === 'closed') return
    this.closeRequested = true
    this.clearTimer('hello')
    this.clearTimer('wait')
    this.clearTimer('ping')
    if (this.state === 'running') {
      this.state = 'closing'
      try {
        this.child?.stdin.end()
      } catch {
        // Already gone: 'close' settles what is left.
      }
      this.handles.close = this.timers.setTimeout(() => this.kill(), graceMs)
    } else if (this.state === 'starting') {
      this.kill()
    } else if (this.state === 'idle') {
      this.settleClosed()
    }
    // 'ending': already killed and waiting for its close; 'closing': asked once before.
    await this.exitedPromise
  }

  /**
   * The verified program, or why there is none. `not-found`: no candidate is a regular file.
   * `not-verified`: a candidate is a regular file, but the verification refused it: its SHA-256
   * manifest is missing, malformed or does not match, as in a folder half changed by an update or
   * an uninstall. Both refuse the start alike.
   */
  private findProgram(): { program: string } | { failure: 'not-found' | 'not-verified' } {
    const candidates =
      this.options.candidates ??
      (() => rustHostProgramCandidates((this.options.isPackaged ?? isPackagedElectronApp)()))
    try {
      const places = candidates()
      // Verified before every start: a regular file at a fixed place with a matching SHA-256 manifest.
      const program = resolveWindowsCommandJobHelper(places)
      if (program) return { program }
      return {
        failure: places.some((place) => isAFile(place)) ? 'not-verified' : 'not-found'
      }
    } catch {
      return { failure: 'not-found' }
    }
  }

  private takeId(): number | undefined {
    if (this.nextId > MAX_ID) return undefined
    return this.nextId++
  }

  private write(frame: Buffer): void {
    const stdin = this.child?.stdin
    if (!stdin) return
    try {
      stdin.write(frame)
    } catch {
      // The process is gone; 'close' decides every request.
    }
  }

  private failStart(): void {
    this.startFailure = 'not-started'
    this.endNow()
    // Without a process there is nothing whose 'close' could settle the start.
    if (!this.spawned) this.settleClosed()
  }

  /** What it wrote was not a valid frame sequence: it is killed and nothing more is taken from it. */
  private protocolFailure(): void {
    this.lostCause = 'protocol'
    this.endNow()
  }

  /**
   * Judges the process dead and kills it. From here nothing it may still write counts, and no
   * request is written to it; the ones waiting are told RustHostLostError once it has really
   * ended. A new request goes to a new process, which waits for this one to be gone first.
   */
  private endNow(): void {
    if (this.state === 'closed') return
    this.state = 'ending'
    this.clearTimer('hello')
    this.clearTimer('wait')
    this.clearTimer('ping')
    this.livenessOn = false
    this.kill()
  }

  private kill(): void {
    try {
      this.child?.kill()
    } catch {
      // Already gone: 'close' settles everything.
    }
  }

  private clearTimer(name: 'hello' | 'wait' | 'ping' | 'close'): void {
    const handle = this.handles[name]
    this.handles[name] = undefined
    if (handle !== undefined) this.timers.clearTimeout(handle)
  }

  /** Starts or stops the liveness ticks after what waits has changed; a frame never moves them. */
  private syncLiveness(): void {
    if (this.pending.size === 0 || this.state !== 'running') {
      this.clearTimer('ping')
      this.livenessOn = false
      this.silentTicks = 0
      this.frameSinceTick = false
      return
    }
    if (this.handles.ping === undefined) {
      // Only what the process writes from now on counts: the silence is measured per wait.
      if (!this.livenessOn) {
        this.livenessOn = true
        this.silentTicks = 0
        this.frameSinceTick = false
      }
      this.handles.ping = this.timers.setTimeout(this.livenessTick, RUST_HOST_PING_INTERVAL_MS)
    }
  }

  /**
   * One tick of the 10 s clock, while at least one request waits. A frame since the last tick
   * says the process is alive and the count starts over; otherwise the silence counts one tick
   * more, and after SILENT_TICKS the process is given one more turn of the event loop (this
   * process may itself have stalled just then) before it is killed. The count does not depend on
   * what the application sends, so a hung process is caught however busy the caller is, and a
   * computer that slept does not count the time it slept.
   */
  private livenessTick = (): void => {
    this.handles.ping = undefined
    if (this.state !== 'running' || this.pending.size === 0) return
    if (this.frameSinceTick) this.silentTicks = 0
    else this.silentTicks += 1
    this.frameSinceTick = false
    if (this.silentTicks >= SILENT_TICKS) {
      this.timers.setImmediate(() => {
        if (this.state !== 'running' || this.pending.size === 0) return
        if (this.frameSinceTick) {
          this.silentTicks = 0
          this.frameSinceTick = false
          this.sendPing()
          this.syncLiveness()
          return
        }
        this.lostCause = 'unresponsive'
        this.endNow()
      })
      return
    }
    this.sendPing()
    this.syncLiveness()
  }

  private sendPing(): void {
    const id = this.takeId()
    if (id === undefined) return
    this.pings.add(id)
    this.write(encodeRustHostFrame({ t: 'ping', id }))
  }

  private onSpawn = (): void => {
    this.spawned = true
  }

  private onError = (): void => {
    if (this.spawned) return
    // No native spawn happened: there is no process that could end later.
    this.startFailure = 'not-started'
    this.settleClosed()
  }

  private onClose = (code: number | null, signal: string | null): void => {
    this.exitCode = code
    this.signal = signal
    this.settleClosed()
  }

  private onStderr = (chunk: Buffer | string): void => {
    // Counted, never kept: a panic message is diagnostic, not something to log or keep.
    this.stderrBytes += chunk.length
  }

  private onHelloTimeout = (): void => {
    if (this.state !== 'starting') return
    this.failStart()
  }

  /**
   * The hello is late: whoever waits for the start is answered `starting`, and nothing more is
   * waited. The process goes on starting; its hello starts it, its silence or end fails it.
   */
  private onWaitTimeout = (): void => {
    this.handles.wait = undefined
    if (this.state !== 'starting') return
    this.rejectStart?.(new RustHostUnavailableError('starting'))
    this.resolveStart = undefined
    this.rejectStart = undefined
  }

  private onData = (chunk: Buffer): void => {
    let frames: unknown[]
    try {
      frames = this.decoder.push(chunk)
    } catch {
      this.protocolFailure()
      return
    }
    for (const frame of frames) {
      if (this.state === 'closed') return
      this.onFrame(frame)
    }
  }

  private onFrame(value: unknown): void {
    // Judged dead, closing or gone: nothing it still writes counts, whatever it is.
    if (this.state === 'ending' || this.state === 'closed') return
    this.frameSinceTick = true
    if (this.state === 'starting') {
      const hello = helloOf(value)
      if (!hello) {
        this.failStart()
        return
      }
      this.hello = hello
      this.clearTimer('hello')
      this.clearTimer('wait')
      this.state = 'running'
      this.options.report?.({
        type: 'started',
        version: hello.version,
        methodCount: hello.methods.length
      })
      this.resolveStart?.()
      this.resolveHello?.()
      return
    }
    if (this.state !== 'running' && this.state !== 'closing') return
    if (!isRecord(value)) return this.protocolFailure()
    if (value.t === 'pong') {
      // A pong to a ping that was never sent means the stream cannot be followed any more.
      if (!isId(value.id) || !this.pings.delete(value.id)) return this.protocolFailure()
      return
    }
    if (value.t !== 'part' && value.t !== 'done' && value.t !== 'error')
      return this.protocolFailure()
    if (!isId(value.id)) return this.protocolFailure()
    const entry = this.pending.get(value.id)
    // Also a second `done`: each request gets exactly one.
    if (!entry) return this.protocolFailure()
    switch (value.t) {
      case 'part':
        if (entry.failure === undefined) {
          try {
            entry.onPart?.(value.value)
          } catch (error) {
            entry.failure = error
          }
        }
        return
      case 'done':
        this.pending.delete(value.id)
        this.options.report?.({ type: 'answered' })
        if (entry.failure !== undefined) entry.reject(entry.failure)
        else entry.resolve(value.value)
        break
      default: {
        const detail = errorDetailOf(value.error)
        if (!detail) return this.protocolFailure()
        this.pending.delete(value.id)
        this.options.report?.({ type: 'answered' })
        entry.reject(new RustHostMethodError(detail))
      }
    }
    this.syncLiveness()
  }

  private settleClosed(): void {
    if (this.state === 'closed') return
    this.state = 'closed'
    this.clearTimer('hello')
    this.clearTimer('wait')
    this.clearTimer('ping')
    this.clearTimer('close')
    const child = this.child
    if (child) {
      child.removeListener('spawn', this.onSpawn)
      child.removeListener('close', this.onClose)
      // The 'error' listeners stay: an error of a pipe that is already closed must not become an
      // uncaught exception of the main process.
      child.stdout?.removeListener('data', this.onData)
      child.stderr?.removeListener('data', this.onStderr)
    }
    const pending = [...this.pending.values()]
    this.pending.clear()
    this.pings.clear()
    for (const entry of pending) entry.reject(new RustHostLostError())
    if (this.closeRequested) {
      this.options.report?.({
        type: 'closed',
        exitCode: this.exitCode,
        signal: this.signal,
        pending: pending.length,
        stderrBytes: this.stderrBytes
      })
    } else if (this.hello) {
      this.options.report?.({
        type: 'lost',
        cause: this.lostCause,
        exitCode: this.exitCode,
        signal: this.signal,
        pending: pending.length,
        stderrBytes: this.stderrBytes
      })
    } else {
      this.options.report?.({ type: 'start-failed', reason: this.startFailure })
    }
    if (this.hello === undefined) {
      // The caller gets what it always got: a program not verified is, to it, not there.
      const failure = new RustHostUnavailableError(
        this.startFailure === 'not-verified' ? 'not-found' : this.startFailure
      )
      this.rejectStart?.(failure)
      this.rejectHello?.(failure)
    }
    this.confirmExit()
  }
}

/** Whether a regular file is at this place. */
const isAFile = (place: string): boolean => {
  try {
    return statSync(place).isFile()
  } catch {
    return false
  }
}
