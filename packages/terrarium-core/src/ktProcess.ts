import { randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import {
  createKtDirectories,
  createKtEnvironment,
  createKtStartArgs,
  getKtStatePath,
  renderKtLlmProfilesYaml,
  type KtDirectories
} from './ktEnvironment'
import { writeKtMcpServers } from './ktMcpServers'
import { syncKtPersonalSkills } from './ktPersonalSkills'
import { killSubProcess, spawnSubProcess } from './subprocess'

const DEFAULT_START_TIMEOUT_MS = 180_000
const DEFAULT_POLL_INTERVAL_MS = 100
const DEFAULT_MAX_PORT_ATTEMPTS = 3
const DEFAULT_PORT_PICK_ATTEMPTS = 100
const KT_PORT_MIN = 20000
const KT_PORT_MAX = 59999
const DEFAULT_STOP_GRACE_MS = 0
const SHUTDOWN_WAIT_MS = 5000
const READY_REQUEST_TIMEOUT_MS = 1000
const KILL_VERIFY_WAIT_MS = 500
const MAX_CAPTURED_STDERR_CHARS = 16 * 1024
const MAX_ERROR_STDERR_LINES = 5
const MAX_ERROR_TEXT_CHARS = 1200
const SHUTDOWN_STATE_CONTENT = '{"status":"shutdown"}'

export type KtStopReason = 'requested' | 'exited' | 'startup-failed'

export type KtProcessState =
  | { status: 'stopped'; reason?: KtStopReason; exitCode?: number | null; signal?: string | null }
  | { status: 'starting' }
  | { status: 'running'; baseUrl: string; pid: number }
  | { status: 'stopping' }

export type KtStartResult = Readonly<{ baseUrl: string; hostToken: string }>

export type KtLaunchCommand = Readonly<{ command: string; args: readonly string[] }>

export type KtPortPickerOptions = Readonly<{
  random?: () => number
  maxAttempts?: number
}>

export type KtProcessOptions = Readonly<{
  userDataDir: string
  pythonPath: string
  ktSourceRoot: string
  modelUrl: string
  modelToken: string
  canvasUrl: string
  canvasToken: string
  ticketKey: string
  /** The user's own folder of skills; KT gets a copy of it, made anew before each start. */
  personalSkillsDir?: string
  timeoutMs?: number
  parentPid?: number
  parentEnv?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  maxPortAttempts?: number
  pollIntervalMs?: number
  stopGraceMs?: number
  onOutput?: (stream: 'stdout' | 'stderr', text: string) => void
  /** Test seam: maps the generated Python launch to another executable while preserving its args. */
  resolveLaunch?: (launch: KtLaunchCommand) => KtLaunchCommand
}>

type ManagedChild = Readonly<{
  pid: number
  statePath: string
  exitPromise: Promise<void>
  isExited: () => boolean
  waitForExit: (timeoutMs: number) => Promise<boolean>
}>

type ActiveProcess = Readonly<{
  child: ManagedChild
  baseUrl: string
  hostToken: string
  result: KtStartResult
}>

type PendingStart = {
  promise: Promise<KtStartResult>
  resolve: (result: KtStartResult) => void
  reject: (error: Error) => void
  settled: boolean
}

type RunStartParams = Readonly<{
  pythonPath: string
  timeoutMs: number
  pollIntervalMs: number
  maxPortAttempts: number
  stopGraceMs: number
  parentPid: number
  parentEnv: NodeJS.ProcessEnv
  signal: AbortSignal
}>

type KtStateInfo =
  | { kind: 'missing' }
  | { kind: 'invalid' }
  | { kind: 'ready'; port: number | null }
  | { kind: 'error'; error: string }
  | { kind: 'other'; status: string }

type OutputBuffers = { stdout: string; stderr: string }

type ReadyProbeResult = { kind: 'status'; status: number } | { kind: 'failed'; reason: string }

type ReadyObservation =
  | { kind: 'no_state' }
  | { kind: 'ready_failed'; reason: string }
  | { kind: 'http_status'; status: number }

function requireText(value: string, name: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${name} is required.`)
  }
  return value
}

function positiveIntegerOr(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer.`)
  }
  return value
}

function nonNegativeIntegerOr(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer.`)
  }
  return value
}

function getPlatformPath(platform: NodeJS.Platform): typeof path.win32 | typeof path.posix {
  return platform === 'win32' ? path.win32 : path.posix
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function redact(text: string, secrets: readonly string[]): string {
  let output = text
  for (const secret of secrets) {
    if (secret !== '') {
      output = output.split(secret).join('[REDACTED]')
    }
  }
  return output
}

function appendLimited(buffer: string, chunk: string, limit: number): string {
  const next = buffer + chunk
  return next.length > limit ? next.slice(next.length - limit) : next
}

function truncateHead(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

function summarizeStderrTail(raw: string, secrets: readonly string[]): string {
  const safe = redact(raw, secrets)
  const lines = safe
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== '')
  const tail = lines.slice(-MAX_ERROR_STDERR_LINES).join('\n')
  return tail.length > MAX_ERROR_TEXT_CHARS ? tail.slice(tail.length - MAX_ERROR_TEXT_CHARS) : tail
}

function isPortConflict(stderr: string, stateError: string): boolean {
  const combined = `${stderr}\n${stateError}`
  return /address already in use|EADDRINUSE|10048|failed to bind|uvicorn thread for port .* died/i.test(
    combined
  )
}

function generateSecret(): string {
  return randomBytes(32).toString('hex')
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

function isLoopbackPortAvailable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer()
    let settled = false
    const finish = (available: boolean): void => {
      if (settled) return
      settled = true
      resolve(available)
    }
    server.unref()
    server.once('error', () => finish(false))
    server.listen(port, '127.0.0.1', () => {
      server.close(() => finish(true))
    })
  })
}

export async function pickKtLoopbackPort(options: KtPortPickerOptions = {}): Promise<number> {
  const random = options.random ?? Math.random
  const maxAttempts = positiveIntegerOr(
    options.maxAttempts,
    DEFAULT_PORT_PICK_ATTEMPTS,
    'maxAttempts'
  )
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const sample = random()
    if (typeof sample !== 'number' || !Number.isFinite(sample) || sample < 0 || sample >= 1) {
      throw new Error('Port random source must return a number in [0, 1).')
    }
    const port = KT_PORT_MIN + Math.floor(sample * (KT_PORT_MAX - KT_PORT_MIN + 1))
    if (await isLoopbackPortAvailable(port)) {
      return port
    }
  }
  throw new Error('Failed to find a free loopback port in range 20000-59999.')
}

async function readStateInfo(statePath: string): Promise<KtStateInfo> {
  try {
    const raw = await fs.readFile(statePath, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed) || typeof parsed.status !== 'string') {
      return { kind: 'invalid' }
    }
    if (parsed.status === 'ready') {
      const port = parsed.port
      return {
        kind: 'ready',
        port: typeof port === 'number' && Number.isInteger(port) ? port : null
      }
    }
    if (parsed.status === 'error') {
      const error = parsed.error
      return { kind: 'error', error: typeof error === 'string' ? error : '' }
    }
    return { kind: 'other', status: parsed.status }
  } catch {
    return { kind: 'missing' }
  }
}

function describeFetchFailure(error: unknown): string {
  if (error instanceof Error) {
    const cause = error.cause
    if (cause instanceof Error) return `${error.message}: ${cause.message}`
    if (cause !== undefined) return `${error.message}: ${String(cause)}`
    return error.message
  }
  return String(error)
}

async function fetchReadyStatus(url: string, signal: AbortSignal): Promise<ReadyProbeResult> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), READY_REQUEST_TIMEOUT_MS)
  const abortListener = (): void => controller.abort()
  if (signal.aborted) controller.abort()
  else signal.addEventListener('abort', abortListener, { once: true })
  try {
    const response = await fetch(url, { signal: controller.signal })
    if (response.body !== null) {
      await response.body.cancel().catch(() => undefined)
    }
    return { kind: 'status', status: response.status }
  } catch (error) {
    return { kind: 'failed', reason: describeFetchFailure(error) }
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', abortListener)
  }
}

function buildTimeoutError(timeoutMs: number, observation: ReadyObservation): Error {
  if (observation.kind === 'ready_failed') {
    return new Error(
      `KT did not become ready within ${timeoutMs} ms: KT wrote a ready state file, but GET /readyz failed: ${observation.reason}.`
    )
  }
  if (observation.kind === 'http_status') {
    return new Error(
      `KT did not become ready within ${timeoutMs} ms: GET /readyz returned HTTP ${observation.status}.`
    )
  }
  return new Error(
    `KT did not become ready within ${timeoutMs} ms: KT did not write a ready state file.`
  )
}

function waitForExitSignal(
  exitPromise: Promise<void>,
  isExited: () => boolean,
  timeoutMs: number
): Promise<boolean> {
  if (isExited()) return Promise.resolve(true)
  return new Promise((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const finish = (value: boolean): void => {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      resolve(value)
    }
    timer = setTimeout(() => finish(isExited()), timeoutMs)
    void exitPromise.then(() => finish(true))
  })
}

function waitUntil(
  milliseconds: number,
  signal: AbortSignal,
  exitPromise: Promise<void>,
  isExited: () => boolean
): Promise<void> {
  if (signal.aborted || isExited()) return Promise.resolve()
  return new Promise((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const finish = (): void => {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      resolve()
    }
    const onAbort = (): void => finish()
    timer = setTimeout(finish, milliseconds)
    signal.addEventListener('abort', onAbort, { once: true })
    void exitPromise.then(finish)
  })
}

export class KtProcess {
  private readonly options: KtProcessOptions
  private state: KtProcessState = { status: 'stopped' }
  private readonly listeners = new Set<(state: KtProcessState) => void>()
  private active: ActiveProcess | null = null
  private child: ManagedChild | null = null
  private startPromise: Promise<KtStartResult> | null = null
  private stopPromise: Promise<void> | null = null
  private pendingStart: PendingStart | null = null
  private startAbort: AbortController | null = null
  private stopRequested = false

  constructor(options: KtProcessOptions) {
    this.options = options
  }

  getState(): KtProcessState {
    return this.state
  }

  subscribe(listener: (state: KtProcessState) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  async start(): Promise<KtStartResult> {
    if (this.stopPromise !== null) {
      return this.startAfterStop(this.stopPromise)
    }
    if (this.active !== null && this.state.status === 'running') {
      return this.active.result
    }
    if (this.startPromise !== null) {
      return this.startPromise
    }
    if (this.child !== null) {
      if (this.isChildAlive(this.child)) {
        throw new Error(
          'Cannot start KT while the previous process is still running; retry stop first.'
        )
      }
      this.child = null
    }
    if (this.state.status === 'stopping') {
      throw new Error('Cannot start KT while a previous stop failed; retry stop first.')
    }
    if (this.pendingStart !== null) {
      return this.pendingStart.promise
    }
    return this.beginStart()
  }

  async stop(): Promise<void> {
    this.cancelPendingStart()
    if (this.stopPromise !== null) {
      return this.stopPromise
    }
    const hasWork =
      this.startPromise !== null ||
      this.active !== null ||
      this.child !== null ||
      this.state.status === 'starting' ||
      this.state.status === 'running' ||
      this.state.status === 'stopping'
    if (!hasWork) {
      return
    }

    this.stopRequested = true
    if (this.startAbort !== null) this.startAbort.abort()
    this.setState({ status: 'stopping' })

    const stopPromise = this.runStop()
    this.stopPromise = stopPromise
    try {
      await stopPromise
    } finally {
      if (this.stopPromise === stopPromise) this.stopPromise = null
    }
  }

  private startAfterStop(stopPromise: Promise<void>): Promise<KtStartResult> {
    if (this.pendingStart !== null) {
      return this.pendingStart.promise
    }
    let resolvePromise: ((value: KtStartResult) => void) | null = null
    let rejectPromise: ((error: Error) => void) | null = null
    const promise = new Promise<KtStartResult>((resolve, reject) => {
      resolvePromise = resolve
      rejectPromise = reject
    })
    const pending: PendingStart = {
      promise,
      resolve: (result) => {
        if (resolvePromise !== null) resolvePromise(result)
      },
      reject: (error) => {
        if (rejectPromise !== null) rejectPromise(error)
      },
      settled: false
    }
    this.pendingStart = pending
    void stopPromise.then(
      () => {
        if (this.pendingStart !== pending || pending.settled) return
        this.pendingStart = null
        this.beginStart().then(
          (result) => {
            if (pending.settled) return
            pending.settled = true
            pending.resolve(result)
          },
          (error: unknown) => {
            if (pending.settled) return
            pending.settled = true
            pending.reject(error instanceof Error ? error : new Error('KT start failed.'))
          }
        )
      },
      (error: unknown) => {
        if (this.pendingStart !== pending || pending.settled) return
        this.pendingStart = null
        pending.settled = true
        pending.reject(error instanceof Error ? error : new Error('Previous KT stop failed.'))
      }
    )
    return promise
  }

  private cancelPendingStart(): void {
    const pending = this.pendingStart
    if (pending === null) return
    this.pendingStart = null
    if (!pending.settled) {
      pending.settled = true
      pending.reject(new Error('KT start was cancelled by a later stop.'))
    }
  }

  private async beginStart(): Promise<KtStartResult> {
    const pythonPath = requireText(this.options.pythonPath, 'pythonPath')
    const timeoutMs = positiveIntegerOr(
      this.options.timeoutMs,
      DEFAULT_START_TIMEOUT_MS,
      'timeoutMs'
    )
    const pollIntervalMs = positiveIntegerOr(
      this.options.pollIntervalMs,
      DEFAULT_POLL_INTERVAL_MS,
      'pollIntervalMs'
    )
    const maxPortAttempts = positiveIntegerOr(
      this.options.maxPortAttempts,
      DEFAULT_MAX_PORT_ATTEMPTS,
      'maxPortAttempts'
    )
    const stopGraceMs = nonNegativeIntegerOr(
      this.options.stopGraceMs,
      DEFAULT_STOP_GRACE_MS,
      'stopGraceMs'
    )
    const parentPid = positiveIntegerOr(this.options.parentPid, process.pid, 'parentPid')
    const parentEnv = this.options.parentEnv ?? process.env

    this.stopRequested = false
    const controller = new AbortController()
    this.startAbort = controller
    this.setState({ status: 'starting' })

    const rawPromise = this.runStart({
      pythonPath,
      timeoutMs,
      pollIntervalMs,
      maxPortAttempts,
      stopGraceMs,
      parentPid,
      parentEnv,
      signal: controller.signal
    })
    this.startPromise = rawPromise
    try {
      return await rawPromise
    } catch (error) {
      if (!this.stopRequested && !controller.signal.aborted) {
        if (this.active === null && this.child === null) {
          this.setState({ status: 'stopped', reason: 'startup-failed' })
        }
      }
      throw error
    } finally {
      if (this.startPromise === rawPromise) this.startPromise = null
      if (this.startAbort === controller) this.startAbort = null
    }
  }

  private async runStop(): Promise<void> {
    const pendingStart = this.startPromise
    if (pendingStart !== null) {
      try {
        await pendingStart
      } catch {
        // Startup was stopped or failed; inspect child/active below for cleanup.
      }
    }

    const graceMs = nonNegativeIntegerOr(
      this.options.stopGraceMs,
      DEFAULT_STOP_GRACE_MS,
      'stopGraceMs'
    )
    const active = this.active
    if (active !== null) {
      await this.stopActiveProcess(active, graceMs)
      if (this.active === active) this.active = null
      if (this.child !== null && this.child.pid === active.child.pid) {
        this.child = null
      }
      this.stopRequested = false
      this.setState({ status: 'stopped', reason: 'requested' })
      return
    }

    const child = this.child
    if (child !== null) {
      if (this.isChildAlive(child)) {
        await this.forceKillChild(child, graceMs)
      }
      if (this.child === child) this.child = null
      this.stopRequested = false
      this.setState({ status: 'stopped', reason: 'requested' })
      return
    }

    this.stopRequested = false
    this.setState({ status: 'stopped', reason: 'requested' })
  }

  private async stopActiveProcess(active: ActiveProcess, graceMs: number): Promise<void> {
    const child = active.child
    if (!this.isChildAlive(child)) return

    let wroteShutdown = false
    try {
      await fs.writeFile(child.statePath, SHUTDOWN_STATE_CONTENT, 'utf8')
      wroteShutdown = true
    } catch {
      wroteShutdown = false
    }
    if (wroteShutdown) {
      const exited = await child.waitForExit(SHUTDOWN_WAIT_MS)
      if (exited || !this.isChildAlive(child)) return
    }
    await this.forceKillChild(child, graceMs)
  }

  private async forceKillChild(child: ManagedChild, graceMs: number): Promise<void> {
    if (!this.isChildAlive(child)) return
    try {
      await killSubProcess(child.pid, graceMs)
    } catch {
      // Verify real process exit below; a failed kill must never look like success.
    }
    if (!(await this.waitForChildGone(child))) {
      throw new Error(`KT process ${child.pid} is still running after stop.`)
    }
  }

  private isChildAlive(child: ManagedChild): boolean {
    if (child.isExited()) return false
    return isProcessAlive(child.pid)
  }

  private async waitForChildGone(child: ManagedChild): Promise<boolean> {
    const deadline = Date.now() + KILL_VERIFY_WAIT_MS
    while (Date.now() < deadline) {
      if (!this.isChildAlive(child)) return true
      await delay(25)
    }
    return !this.isChildAlive(child)
  }

  private async runStart(params: RunStartParams): Promise<KtStartResult> {
    const platform = this.options.platform ?? process.platform
    const directories = createKtDirectories(this.options.userDataDir, platform)
    const hostToken = generateSecret()
    const modelUrl = requireText(this.options.modelUrl, 'modelUrl')
    const modelToken = requireText(this.options.modelToken, 'modelToken')
    const canvasUrl = requireText(this.options.canvasUrl, 'canvasUrl')
    const canvasToken = requireText(this.options.canvasToken, 'canvasToken')
    const ticketKey = requireText(this.options.ticketKey, 'ticketKey')
    const ktSourceRoot = requireText(this.options.ktSourceRoot, 'ktSourceRoot')
    const childEnv = createKtEnvironment({
      userDataDir: this.options.userDataDir,
      ktSourceRoot,
      parentEnv: params.parentEnv,
      hostToken,
      modelUrl,
      modelToken,
      canvasUrl,
      canvasToken,
      ticketKey,
      platform
    })
    const secrets: readonly string[] = [
      hostToken,
      modelUrl,
      modelToken,
      canvasUrl,
      canvasToken,
      ticketKey
    ]

    await this.prepareDirectories(directories, platform)
    if (this.options.personalSkillsDir) {
      await syncKtPersonalSkills({
        source: this.options.personalSkillsDir,
        home: directories.home,
        record: path.join(directories.root, 'personal-skills.json'),
        staging: path.join(directories.root, 'personal-skills-staging'),
        log: (message) => console.warn(`[KT] ${message}`)
      })
    }
    const statePath = getKtStatePath(directories, platform)
    const deadline = Date.now() + params.timeoutMs

    for (let attempt = 0; attempt < params.maxPortAttempts; attempt += 1) {
      if (params.signal.aborted || this.stopRequested) {
        throw new Error('KT startup was stopped.')
      }
      const remainingBeforeAttempt = deadline - Date.now()
      if (remainingBeforeAttempt <= 0) {
        throw buildTimeoutError(params.timeoutMs, { kind: 'no_state' })
      }

      const port = await pickKtLoopbackPort()
      try {
        await fs.rm(statePath, { force: true })
      } catch {
        throw new Error(`Failed to remove the KT state file at ${statePath}.`)
      }
      const args = createKtStartArgs({
        directories,
        port,
        parentPid: params.parentPid,
        platform
      })
      const baseUrl = `http://127.0.0.1:${port}`

      const attemptState: { pid: number | null; child: ManagedChild | null } = {
        pid: null,
        child: null
      }
      let exited = false
      let exitCode: number | null = null
      let exitSignal: string | null = null
      let stderrBuffer = ''
      let launchFailure: Error | null = null
      let launchCommand: string | null = null
      let resolveExit: (() => void) | null = null
      const outputBuffers: OutputBuffers = { stdout: '', stderr: '' }
      const exitPromise = new Promise<void>((resolve) => {
        resolveExit = resolve
      })
      const notifyExit = (): void => {
        exited = true
        if (resolveExit !== null) {
          const done = resolveExit
          resolveExit = null
          done()
        }
      }

      try {
        const launch = this.resolveLaunch({ command: params.pythonPath, args })
        launchCommand = launch.command
        const spawnPromise = spawnSubProcess('kt', {
          command: launch.command,
          args: [...launch.args],
          cwd: directories.work,
          env: childEnv,
          windowsHide: true,
          hooks: {
            afterStart: (pid: number) => {
              attemptState.pid = pid
              const childRecord: ManagedChild = {
                pid,
                statePath,
                exitPromise,
                isExited: () => exited,
                waitForExit: (timeoutMs: number) =>
                  waitForExitSignal(exitPromise, () => exited, timeoutMs)
              }
              attemptState.child = childRecord
              this.child = childRecord
            },
            onStdout: (data: string) => {
              this.handleOutputChunk('stdout', data, secrets, outputBuffers)
            },
            onStderr: (data: string) => {
              stderrBuffer = appendLimited(stderrBuffer, data, MAX_CAPTURED_STDERR_CHARS)
              this.handleOutputChunk('stderr', data, secrets, outputBuffers)
            },
            onClose: (code: number | null, signal: string | null) => {
              exitCode = code
              exitSignal = signal
              this.flushOutputBuffers(outputBuffers, secrets)
              notifyExit()
              const closedPid = attemptState.pid
              if (closedPid !== null && this.child !== null && this.child.pid === closedPid) {
                this.child = null
              }
              if (
                !this.stopRequested &&
                this.active !== null &&
                closedPid !== null &&
                this.active.child.pid === closedPid
              ) {
                this.active = null
                this.setState({
                  status: 'stopped',
                  reason: 'exited',
                  exitCode: code,
                  signal
                })
              }
            },
            onError: (error: Error) => {
              if (attemptState.pid === null) {
                launchFailure = error
                stderrBuffer = appendLimited(stderrBuffer, error.message, MAX_CAPTURED_STDERR_CHARS)
                notifyExit()
              }
            }
          }
        })
        void spawnPromise.catch((error: unknown) => {
          if (!exited && attemptState.pid === null) {
            const failure = error instanceof Error ? error : new Error('spawn failed')
            if (launchFailure === null) launchFailure = failure
            stderrBuffer = appendLimited(stderrBuffer, failure.message, MAX_CAPTURED_STDERR_CHARS)
            notifyExit()
          }
        })

        await this.waitUntilReady({
          baseUrl,
          port,
          statePath,
          timeoutMs: params.timeoutMs,
          deadline,
          pollIntervalMs: params.pollIntervalMs,
          signal: params.signal,
          exitPromise,
          isExited: () => exited
        })
        if (params.signal.aborted || this.stopRequested) {
          throw new Error('KT startup was stopped.')
        }
        if (exited) {
          throw new Error('KT process exited during startup.')
        }
        const startedPid = attemptState.pid
        const startedChild = attemptState.child
        if (startedPid === null || startedChild === null) {
          throw new Error('KT process did not report a process id.')
        }

        const result: KtStartResult = Object.freeze({ baseUrl, hostToken })
        this.active = {
          child: startedChild,
          baseUrl,
          hostToken,
          result
        }
        this.setState({ status: 'running', baseUrl, pid: startedPid })
        return result
      } catch (error) {
        this.flushOutputBuffers(outputBuffers, secrets)
        const exitedBeforeCleanup = exited
        const exitCodeBeforeCleanup = exitCode
        const exitSignalBeforeCleanup = exitSignal
        const launchFailureBeforeCleanup = launchFailure
        const launchCommandBeforeCleanup = launchCommand
        const stderrBeforeCleanup = stderrBuffer
        const stateInfo = await readStateInfo(statePath)
        const stateError = stateInfo.kind === 'error' ? stateInfo.error : ''

        let cleanupError: Error | null = null
        const childBeforeCleanup = attemptState.child
        if (childBeforeCleanup !== null) {
          if (this.isChildAlive(childBeforeCleanup)) {
            try {
              await this.forceKillChild(childBeforeCleanup, params.stopGraceMs)
            } catch (killError) {
              cleanupError =
                killError instanceof Error ? killError : new Error('Failed to stop the KT process.')
            }
          }
          if (
            cleanupError === null &&
            this.child !== null &&
            this.child.pid === childBeforeCleanup.pid
          ) {
            this.child = null
          }
        }

        const conflict =
          !params.signal.aborted &&
          !this.stopRequested &&
          isPortConflict(stderrBeforeCleanup, stateError)
        if (cleanupError === null && conflict && attempt + 1 < params.maxPortAttempts) {
          continue
        }
        if (cleanupError !== null) {
          throw cleanupError
        }
        if (params.signal.aborted || this.stopRequested) {
          throw new Error('KT startup was stopped.')
        }
        throw this.buildStartupError({
          error,
          stateError,
          launchFailure: launchFailureBeforeCleanup,
          launchCommand: launchCommandBeforeCleanup,
          stderrBuffer: stderrBeforeCleanup,
          secrets,
          exited: exitedBeforeCleanup,
          exitCode: exitCodeBeforeCleanup,
          exitSignal: exitSignalBeforeCleanup,
          attemptPid: attemptState.pid
        })
      }
    }

    throw new Error('KT startup failed.')
  }

  private buildStartupError(input: {
    error: unknown
    stateError: string
    launchFailure: Error | null
    launchCommand: string | null
    stderrBuffer: string
    secrets: readonly string[]
    exited: boolean
    exitCode: number | null
    exitSignal: string | null
    attemptPid: number | null
  }): Error {
    if (input.stateError !== '') {
      return new Error(
        `KT startup failed: ${truncateHead(
          redact(input.stateError, input.secrets),
          MAX_ERROR_TEXT_CHARS
        )}`
      )
    }
    if (
      input.launchCommand !== null &&
      (input.launchFailure !== null || input.attemptPid === null)
    ) {
      const detailRaw =
        input.launchFailure !== null ? input.launchFailure.message : input.stderrBuffer
      const detail =
        detailRaw.trim() === ''
          ? ''
          : `: ${truncateHead(redact(detailRaw, input.secrets), MAX_ERROR_TEXT_CHARS)}`
      return new Error(
        `Could not start Python at ${redact(input.launchCommand, input.secrets)}${detail}`
      )
    }
    if (input.exited) {
      const tail = summarizeStderrTail(input.stderrBuffer, input.secrets)
      const suffix = tail === '' ? '' : `\n${tail}`
      return new Error(
        `KT exited during startup (code=${String(input.exitCode)}, signal=${String(input.exitSignal)}).${suffix}`
      )
    }
    return this.sanitizeError(input.error, input.secrets)
  }

  private async prepareDirectories(
    directories: KtDirectories,
    platform: NodeJS.Platform
  ): Promise<void> {
    const pathImpl = getPlatformPath(platform)
    const directoryList = [
      directories.root,
      directories.config,
      directories.home,
      pathImpl.join(directories.home, 'AppData', 'Roaming'),
      pathImpl.join(directories.home, 'AppData', 'Local'),
      directories.temp,
      directories.logs,
      directories.work,
      directories.pycache
    ]
    for (const directory of directoryList) {
      await fs.mkdir(directory, { recursive: true })
    }
    await writeKtMcpServers(pathImpl.join(directories.config, 'mcp_servers.yaml'), (message) =>
      console.warn(`[KT] ${message}`)
    )
    await fs.writeFile(
      pathImpl.join(directories.config, 'llm_profiles.yaml'),
      renderKtLlmProfilesYaml(),
      'utf8'
    )
  }

  private resolveLaunch(launch: KtLaunchCommand): KtLaunchCommand {
    const resolver = this.options.resolveLaunch
    const resolved = resolver === undefined ? launch : resolver(launch)
    const command = requireText(resolved.command, 'launch.command')
    if (!Array.isArray(resolved.args) || resolved.args.some((arg) => typeof arg !== 'string')) {
      throw new Error('launch.args must be an array of strings.')
    }
    return { command, args: resolved.args }
  }

  private async waitUntilReady(input: {
    baseUrl: string
    port: number
    statePath: string
    timeoutMs: number
    deadline: number
    pollIntervalMs: number
    signal: AbortSignal
    exitPromise: Promise<void>
    isExited: () => boolean
  }): Promise<void> {
    let lastObservation: ReadyObservation = { kind: 'no_state' }
    while (true) {
      if (input.signal.aborted || this.stopRequested) {
        throw new Error('KT startup was stopped.')
      }
      if (input.isExited()) {
        throw new Error('KT process exited during startup.')
      }
      if (Date.now() >= input.deadline) {
        throw buildTimeoutError(input.timeoutMs, lastObservation)
      }

      const state = await readStateInfo(input.statePath)
      if (state.kind === 'error') {
        throw new Error('KT startup reported an error.')
      }
      if (state.kind === 'ready' && state.port === input.port) {
        const probe = await fetchReadyStatus(`${input.baseUrl}/readyz`, input.signal)
        if (input.signal.aborted || this.stopRequested) {
          throw new Error('KT startup was stopped.')
        }
        if (input.isExited()) {
          throw new Error('KT process exited during startup.')
        }
        if (probe.kind === 'failed') {
          lastObservation = { kind: 'ready_failed', reason: probe.reason }
        } else if (probe.status === 200) {
          const confirmed = await readStateInfo(input.statePath)
          if (confirmed.kind === 'ready' && confirmed.port === input.port) {
            if (input.isExited()) {
              throw new Error('KT process exited during startup.')
            }
            return
          }
          lastObservation = { kind: 'no_state' }
        } else {
          lastObservation = { kind: 'http_status', status: probe.status }
        }
      } else {
        lastObservation = { kind: 'no_state' }
      }
      if (input.signal.aborted || this.stopRequested) {
        throw new Error('KT startup was stopped.')
      }
      if (input.isExited()) {
        throw new Error('KT process exited during startup.')
      }

      const remaining = input.deadline - Date.now()
      if (remaining <= 0) {
        throw buildTimeoutError(input.timeoutMs, lastObservation)
      }
      await waitUntil(
        Math.min(input.pollIntervalMs, remaining),
        input.signal,
        input.exitPromise,
        input.isExited
      )
    }
  }

  private handleOutputChunk(
    stream: 'stdout' | 'stderr',
    data: string,
    secrets: readonly string[],
    buffers: OutputBuffers
  ): void {
    buffers[stream] += data
    let newlineIndex = buffers[stream].indexOf('\n')
    while (newlineIndex !== -1) {
      const line = buffers[stream].slice(0, newlineIndex + 1)
      buffers[stream] = buffers[stream].slice(newlineIndex + 1)
      this.emitOutput(stream, redact(line, secrets))
      newlineIndex = buffers[stream].indexOf('\n')
    }
  }

  private flushOutputBuffers(buffers: OutputBuffers, secrets: readonly string[]): void {
    const streams: ReadonlyArray<'stdout' | 'stderr'> = ['stdout', 'stderr']
    for (const stream of streams) {
      const pending = buffers[stream]
      if (pending !== '') {
        buffers[stream] = ''
        this.emitOutput(stream, redact(pending, secrets))
      }
    }
  }

  private emitOutput(stream: 'stdout' | 'stderr', text: string): void {
    const listener = this.options.onOutput
    if (listener === undefined) return
    try {
      listener(stream, text)
    } catch {
      // Output listeners must never break process lifecycle handling.
    }
  }

  private sanitizeError(error: unknown, secrets: readonly string[]): Error {
    const message = error instanceof Error ? error.message : 'KT startup failed.'
    return new Error(redact(message, secrets))
  }

  private setState(state: KtProcessState): void {
    this.state = state
    for (const listener of [...this.listeners]) {
      try {
        listener(state)
      } catch {
        // Subscriber failures are isolated from the process state machine.
      }
    }
  }
}
