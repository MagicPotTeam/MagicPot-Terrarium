// The one Rust host of the whole application: started on the first request that needs it, kept
// until the application exits, started again after it ended, and given up on after three faults
// in a row. Nothing here is loaded for closing when nothing was ever started: the process module
// is imported only when a process has to be started.
import { RustHostUnavailableError, type RustHostClient } from './types'
import type { RustHostProcessEvent, RustHostProcess, RustHostProcessOptions } from './hostProcess'

/** Consecutive faults (a start that failed, or a process that ended) after which the rest of this
 * run uses the TypeScript implementation. Any normal answer (done or error) counts them down. */
export const RUST_HOST_FAILURES_BEFORE_DISABLED = 3

/** Trusted main-owned test seams only. No IPC method exposes these. */
export type RustHostOptions = Pick<
  RustHostProcessOptions,
  'spawn' | 'candidates' | 'isPackaged' | 'timers'
> & {
  /** The host is built for Windows only; anywhere else nothing is looked for or started. */
  platform?: NodeJS.Platform
  /**
   * A request waits for the hello however long the start takes, as if RUST_HOST_START_WAIT_MS
   * did not exist. For the tests of the real program: one that was answered `starting` would
   * pass by the TypeScript implementation without saying so.
   */
  waitForStart?: boolean
  /** Sees every process event besides the log, for a test that must know the host answered. */
  report?: (event: RustHostProcessEvent) => void
}

let testOptions: RustHostOptions | undefined
let current: RustHostProcess | undefined
let starting: Promise<RustHostProcess> | undefined
let closing = false
let disabled = false
let consecutiveFailures = 0

const refuseWhenUnavailable = (): void => {
  if (closing) throw new RustHostUnavailableError('closing')
  if (disabled) throw new RustHostUnavailableError('disabled')
  // Not a fault of the host and not counted: there is no program to find on this system.
  if ((testOptions?.platform ?? process.platform) !== 'win32')
    throw new RustHostUnavailableError('not-found')
}

function ensureProcess(): Promise<RustHostProcess> {
  if (current?.isRunning) return Promise.resolve(current)
  if (starting) return starting
  if (current?.isStarting) {
    // Its start was already answered `starting`: the wait from the spawn is over. Nothing is sent
    // to it and nothing more is waited, unless a test asks to wait for the hello.
    if (!testOptions?.waitForStart) return Promise.reject(new RustHostUnavailableError('starting'))
    const waiting = current
    return waiting.waitForHello().then(() => started(waiting))
  }
  starting = startAfter(current).finally(() => {
    starting = undefined
  })
  return starting
}

async function startAfter(previous: RustHostProcess | undefined): Promise<RustHostProcess> {
  // Never a second process while the last one may still be writing.
  if (previous) await previous.exited
  refuseWhenUnavailable()
  const { RustHostProcess } = await import('./hostProcess')
  refuseWhenUnavailable()
  const next = new RustHostProcess({
    ...testOptions,
    report: (event) => {
      onProcessEvent(event)
      testOptions?.report?.(event)
    }
  })
  current = next
  let failure: unknown
  try {
    await next.start()
  } catch (error) {
    failure = error
  }
  if (
    failure instanceof RustHostUnavailableError &&
    failure.reason === 'starting' &&
    testOptions?.waitForStart
  ) {
    // Asked to wait for the hello: the request does, and the start's failure is told as below.
    failure = await next.waitForHello().then(
      () => undefined,
      (error: unknown) => error
    )
  }
  if (failure !== undefined) {
    // A start that was cut short by closing is the application's doing, not a fault of the host.
    if (closing) throw new RustHostUnavailableError('closing')
    // `starting`: the process stays current and serves once it said hello.
    throw failure
  }
  return started(next)
}

/** What comes after the hello of a process: under closing it is ended at once, otherwise it serves. */
async function started(process: RustHostProcess): Promise<RustHostProcess> {
  if (closing) {
    await process.close()
    throw new RustHostUnavailableError('closing')
  }
  return process
}

function countFault(line: string): void {
  consecutiveFailures += 1
  if (consecutiveFailures >= RUST_HOST_FAILURES_BEFORE_DISABLED) disabled = true
  const record = `${line} consecutive=${consecutiveFailures}`
  console.warn(disabled ? `[RustHost] ${record} disabled=true` : `[RustHost] ${record}`)
}

/** Lifecycle facts only: categories, counts and codes. Never a path, a name or content. */
function onProcessEvent(event: RustHostProcessEvent): void {
  switch (event.type) {
    case 'started':
      console.info(`[RustHost] started version=${event.version} methods=${event.methodCount}`)
      return
    case 'answered':
      consecutiveFailures = 0
      return
    case 'start-failed':
      // A start cut short by closing is the application's doing, not a fault of the host.
      if (closing) return
      countFault(`start failed reason=${event.reason}`)
      return
    case 'lost':
      // Nor is a process that had to be killed at the end.
      if (closing) return
      countFault(
        `lost cause=${event.cause} exitCode=${event.exitCode} signal=${event.signal} ` +
          `pending=${event.pending} stderrBytes=${event.stderrBytes}`
      )
      return
    case 'closed':
      console.info(
        `[RustHost] closed exitCode=${event.exitCode} signal=${event.signal} ` +
          `pending=${event.pending} stderrBytes=${event.stderrBytes}`
      )
  }
}

const client: RustHostClient = Object.freeze({
  call(
    method: string,
    params: Readonly<Record<string, unknown>>,
    onPart?: (value: unknown) => void
  ): Promise<unknown> {
    if (disabled) return Promise.reject(new RustHostUnavailableError('disabled'))
    if (closing) return Promise.reject(new RustHostUnavailableError('closing'))
    // Checked here too, synchronously, so nothing is even imported on a system without the host.
    if ((testOptions?.platform ?? process.platform) !== 'win32')
      return Promise.reject(new RustHostUnavailableError('not-found'))
    return send(method, params, onPart, false)
  }
})

async function send(
  method: string,
  params: Readonly<Record<string, unknown>>,
  onPart: ((value: unknown) => void) | undefined,
  retried: boolean
): Promise<unknown> {
  const process = await ensureProcess()
  try {
    return await process.call(method, params, onPart)
  } catch (error) {
    // It ended between the start and the write: nothing was sent, so one fresh start is fair.
    if (!retried && error instanceof RustHostUnavailableError && error.reason === 'not-started')
      return send(method, params, onPart, true)
    throw error
  }
}

/** The client every service shares. The same object every time; safe to keep. */
export function getRustHostClient(): RustHostClient {
  return client
}

/**
 * Ends the process: stdin is closed, it has a few seconds to finish what it accepted, then it is
 * killed. Resolves once it is really gone, so its program file is no longer in use. Afterwards
 * every call is RustHostUnavailableError('closing'). Starts nothing, and when nothing was ever
 * started it loads nothing either.
 */
export async function closeRustHost(): Promise<void> {
  closing = true
  // A process still starting is killed at once rather than left to wait out its hello.
  await current?.close()
  if (starting) await starting.catch(() => undefined)
  // What was starting meanwhile is now current: close it too, once its start settled.
  await current?.close()
  current = undefined
}

/** Main-owned test seam: the spawn, candidates, packaged check and timers of the next processes. */
export function setRustHostOptionsForTest(options: RustHostOptions | undefined): void {
  testOptions = options
}

/** Main-owned test seam: ends any process at once and forgets the faults and options of this run. */
export async function resetRustHostForTest(): Promise<void> {
  closing = true
  await current?.close(0)
  if (starting) await starting.catch(() => undefined)
  await current?.close(0)
  current = undefined
  starting = undefined
  closing = false
  disabled = false
  consecutiveFailures = 0
  testOptions = undefined
}
