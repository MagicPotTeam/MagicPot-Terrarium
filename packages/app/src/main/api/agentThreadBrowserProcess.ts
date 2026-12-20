/**
 * Browser child process launcher skeleton (B4a).
 *
 * Launches the existing MagicPot Job Object helper with the browser child command, keeps its
 * stdio bounded, reads the helper's `MAGICPOT_JOB_EMPTY <nonce>` receipt from stderr, and closes
 * strictly in the run13 order:
 *   1. call `requestGracefulClose`, wait up to 5s for the helper `exit` event;
 *   2. at the deadline kill ONLY our own helper PID (at most once);
 *   3. wait for the helper `exit` event;
 *   4. after exit, wait briefly (500ms) for stdio `close`; if it does not arrive, destroy our own
 *      read ends and record `closeTimedOut: true` (stdio close is NOT the completion signal),
 *      then poll the injected exit-status probe for the process tree up to 3s.
 *
 * All effects (spawn, kill, exit probe, clock, helper resolution, graceful-close request) are
 * injected so the state machine is deterministic in unit tests. Helper path/SHA resolution is
 * injected; B4b implements the packaged resolver. This module never kills by process name and
 * never kills more than the one helper PID it spawned.
 * BrowserProcessSession.exited() reports exit-seen && nativeEmpty (read live; both monotonic).
 * BrowserProcessSession.killNow() skips grace and shares the same close promise (idempotent, bounded).
 */
import { spawn as nodeSpawn } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { resolveCapableWindowsCommandJobHelper } from '../magicAgentPlatform2/toolHost/windowsJobObjectConfinement'

export const BROWSER_HELPER_MEMORY_BYTES = '2147483648'
export const BROWSER_HELPER_CPU_MS = '60000'
export const BROWSER_HELPER_MAX_PROCESSES = '32'
export const BROWSER_HELPER_CHILD_STDIO_NUL_FLAG = '--child-stdio=nul'
export const BROWSER_HELPER_CHILD_FLAG = '--magicpot-isolated-browser-child'
export const BROWSER_HELPER_SUPPORT_PROBE_ARGS = ['--supports', 'child-stdio-nul'] as const
export const BROWSER_HELPER_SUPPORT_OUTPUT = 'magicpot-command-job:child-stdio-nul'
export const BROWSER_HELPER_SUPPORT_TIMEOUT_MS = 2000
export const BROWSER_HELPER_SUPPORT_MAX_OUTPUT_BYTES = 1024
export const BROWSER_PROCESS_GRACE_MS = 5000
export const BROWSER_PROCESS_KILL_EXIT_TIMEOUT_MS = 5000
export const BROWSER_PROCESS_TREE_EXIT_TIMEOUT_MS = 3000
export const BROWSER_PROCESS_TREE_PROBE_INTERVAL_MS = 250
export const BROWSER_PROCESS_CLOSE_EVENT_GRACE_MS = 500
export const BROWSER_PROCESS_STDIO_LIMIT_BYTES = 1024 * 1024
export const BROWSER_PROCESS_STDERR_CARRY_BYTES = 4096
export const BROWSER_CHILD_PIPE_PREFIX = String.raw`\\.\pipe\magicpot-browser-`
const BROWSER_CHILD_PIPE_SUFFIX = /^[a-f0-9]{32}$/
const HEX64 = /^[a-f0-9]{64}$/
const ENV_WHITELIST = ['SystemRoot', 'WINDIR', 'TEMP', 'TMP'] as const

export type BrowserHelperResolution = Readonly<{
  helperPath: string
  sha256: string
}>

export type BrowserHelperProbeProcess = {
  readonly stdout?: {
    on(event: 'data', listener: (chunk: Buffer | string) => void): unknown
  } | null
  once(event: 'error', listener: () => void): unknown
  once(event: 'close', listener: (code: number | null) => void): unknown
  kill?: () => void
}

export type BrowserHelperProbeSpawn = (
  command: string,
  args: readonly string[],
  options: {
    shell: false
    windowsHide: true
    stdio: ['ignore', 'pipe', 'ignore']
  }
) => BrowserHelperProbeProcess

export type BrowserHelperResolverDeps = Readonly<{
  resolveCapableHelper?: () => Promise<string | undefined>
  readHelperSha256?: (helperPath: string) => string | undefined
  probeSupportsNul?: (helperPath: string) => Promise<boolean>
}>

export type BrowserChildEnvInput = Readonly<{
  pipe: string
  nonce: string
  profile: string
  completionNonce: string
}>

export type BrowserProcessStream = {
  on(event: 'data' | 'error', listener: (...args: unknown[]) => void): unknown
  destroy?: () => void
}

export type BrowserChildProcessLike = {
  readonly pid?: number
  once(event: 'exit', listener: (code: number | null, signal: string | null) => void): unknown
  once(event: 'close', listener: () => void): unknown
  on(event: 'error', listener: (error: unknown) => void): unknown
  readonly stdout?: BrowserProcessStream
  readonly stderr?: BrowserProcessStream
}

export type BrowserCloseResult = Readonly<{
  graceful: boolean
  killed: boolean
  exitCode: number | null
  signal: string | null
  nativeEmpty: boolean
  closeTimedOut: boolean
  exitTimedOut: boolean
  survivors: readonly number[]
}>

export type BrowserProcessSession = Readonly<{
  readonly pid: number | undefined
  close(): Promise<BrowserCloseResult>
  exited(): boolean
  killNow(): Promise<BrowserCloseResult>
}>

export type BrowserProcessLauncher = Readonly<{
  launch(childEnv: BrowserChildEnvInput): BrowserProcessSession
}>

export type BrowserProcessLauncherDeps = Readonly<{
  spawn: (
    command: string,
    args: readonly string[],
    options: {
      shell: false
      windowsHide: true
      env: NodeJS.ProcessEnv
      stdio: ['ignore', 'pipe', 'pipe']
    }
  ) => BrowserChildProcessLike
  /** Kill only the given helper PID (SIGKILL); injected so tests can observe calls. */
  killProcess: (pid: number) => void
  /**
   * Injected "exit status" probe for the Job's process tree. Returns PIDs that are still alive
   * (empty array = confirmed exited). Called repeatedly up to 3s after the helper exit event.
   */
  probeSurvivors: (helperPid: number | undefined) => readonly number[] | Promise<readonly number[]>
  requestGracefulClose: () => void | Promise<void>
  resolveHelper: () => BrowserHelperResolution | null
  now: () => number
  setTimeout: (handler: () => void, ms: number) => unknown
  clearTimeout: (handle: unknown) => void
  execPath?: string
  packaged?: boolean
  appRoot?: string
  baseEnv?: NodeJS.ProcessEnv
}>

const errorCodeOf = (error: unknown): string | undefined => {
  if (error !== null && typeof error === 'object' && 'code' in error) {
    const code = error.code
    if (typeof code === 'string') return code
  }
  return undefined
}

export const createHelperSurvivorProbe = (
  signalProcess: (pid: number, signal: 0) => void
): BrowserProcessLauncherDeps['probeSurvivors'] => {
  return (pid: number | undefined): readonly number[] => {
    if (pid === undefined) throw new Error('the browser helper pid is unknown')
    try {
      signalProcess(pid, 0)
      return [pid]
    } catch (error) {
      if (errorCodeOf(error) === 'ESRCH') return []
      return [pid]
    }
  }
}

export const systemHelperSurvivorProbe = createHelperSurvivorProbe((pid, signal) => {
  process.kill(pid, signal)
})

const isPromiseLike = (value: unknown): value is Promise<void> =>
  value !== null && typeof value === 'object' && 'then' in value && typeof value.then === 'function'

const byteLength = (chunk: unknown): number =>
  Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk), 'utf8')

const chunkText = (chunk: unknown): string =>
  Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)

const validateLaunchContext = (childEnv: BrowserChildEnvInput): void => {
  if (
    typeof childEnv.pipe !== 'string' ||
    !childEnv.pipe.startsWith(BROWSER_CHILD_PIPE_PREFIX) ||
    !BROWSER_CHILD_PIPE_SUFFIX.test(childEnv.pipe.slice(BROWSER_CHILD_PIPE_PREFIX.length))
  )
    throw new Error('Invalid browser child pipe.')
  if (typeof childEnv.nonce !== 'string' || !HEX64.test(childEnv.nonce))
    throw new Error('Invalid browser child nonce.')
  if (typeof childEnv.profile !== 'string' || !path.isAbsolute(childEnv.profile))
    throw new Error('Invalid browser child profile.')
  if (typeof childEnv.completionNonce !== 'string' || !HEX64.test(childEnv.completionNonce))
    throw new Error('Invalid browser job completion nonce.')
}

const validateHelper = (helper: BrowserHelperResolution | null): BrowserHelperResolution => {
  if (
    helper === null ||
    typeof helper.helperPath !== 'string' ||
    !path.isAbsolute(helper.helperPath) ||
    typeof helper.sha256 !== 'string' ||
    !HEX64.test(helper.sha256)
  )
    throw new Error('Browser helper resolution is unavailable.')
  return helper
}

const defaultProbeSpawn: BrowserHelperProbeSpawn = (command, args, options) =>
  nodeSpawn(command, [...args], options) as unknown as BrowserHelperProbeProcess

/**
 * Runs `<helper> --supports child-stdio-nul` (bounded 2s, max 1024 output bytes, no shell).
 * Only exit 0 with the exact fixed line counts as support; everything else is fail-closed.
 */
export const probeBrowserHelperSupportsNul = (
  helper: string,
  spawnProcess: BrowserHelperProbeSpawn = defaultProbeSpawn,
  timeoutMs: number = BROWSER_HELPER_SUPPORT_TIMEOUT_MS,
  maxOutputBytes: number = BROWSER_HELPER_SUPPORT_MAX_OUTPUT_BYTES
): Promise<boolean> =>
  new Promise((resolve) => {
    let output = ''
    let settled = false
    let probe: BrowserHelperProbeProcess | undefined
    const finish = (value: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const terminate = (): void => {
      try {
        probe?.kill?.()
      } catch {
        /* probe may already be gone */
      }
    }
    const timer = setTimeout(() => {
      terminate()
      finish(false)
    }, timeoutMs)
    try {
      probe = spawnProcess(helper, BROWSER_HELPER_SUPPORT_PROBE_ARGS, {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore']
      })
    } catch {
      finish(false)
      return
    }
    probe.stdout?.on('data', (chunk: Buffer | string) => {
      output += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
      if (Buffer.byteLength(output, 'utf8') > maxOutputBytes) {
        terminate()
        finish(false)
      }
    })
    probe.once('error', () => finish(false))
    probe.once('close', (code: number | null) =>
      finish(code === 0 && output.trim() === BROWSER_HELPER_SUPPORT_OUTPUT)
    )
  })

const defaultReadHelperSha256 = (helperPath: string): string | undefined => {
  try {
    const manifest = `${helperPath}.sha256`
    const stat = statSync(manifest)
    if (!stat.isFile() || stat.size < 1 || stat.size > 4096) return undefined
    const value = readFileSync(manifest, 'ascii').trim().toLowerCase()
    return HEX64.test(value) ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * Browser helper resolution: reuse `resolveCapableWindowsCommandJobHelper` (canonical path,
 * sibling SHA-256 manifest, v2 capability), then require the `--supports child-stdio-nul`
 * probe. Any failing step returns undefined (unavailable); callers must not fall back to a
 * helper without `--child-stdio=nul` support.
 */
export async function resolveBrowserHelper(
  deps: BrowserHelperResolverDeps = {}
): Promise<BrowserHelperResolution | undefined> {
  const resolveCapable =
    deps.resolveCapableHelper ?? (() => resolveCapableWindowsCommandJobHelper())
  let helperPath: string | undefined
  try {
    helperPath = await resolveCapable()
  } catch {
    return undefined
  }
  if (typeof helperPath !== 'string' || !path.isAbsolute(helperPath)) return undefined
  let sha256: string | undefined
  try {
    sha256 = (deps.readHelperSha256 ?? defaultReadHelperSha256)(helperPath)
  } catch {
    return undefined
  }
  if (typeof sha256 !== 'string' || !HEX64.test(sha256)) return undefined
  let supported = false
  try {
    supported = await (
      deps.probeSupportsNul ?? ((helper) => probeBrowserHelperSupportsNul(helper))
    )(helperPath)
  } catch {
    return undefined
  }
  if (!supported) return undefined
  return Object.freeze({ helperPath, sha256 })
}

export function createBrowserProcessLauncher(
  deps: BrowserProcessLauncherDeps
): BrowserProcessLauncher {
  const execPath = deps.execPath ?? process.execPath
  const packaged = deps.packaged === true
  const appRoot = deps.appRoot
  const baseEnv = deps.baseEnv ?? process.env
  const setTimer = deps.setTimeout
  const clearTimer = deps.clearTimeout
  const now = deps.now

  const delay = (ms: number): Promise<void> =>
    ms <= 0 ? Promise.resolve() : new Promise<void>((resolve) => setTimer(resolve, ms))

  const buildEnv = (childEnv: BrowserChildEnvInput): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = {}
    for (const key of ENV_WHITELIST) {
      const value = baseEnv[key]
      if (typeof value === 'string') env[key] = value
    }
    env.MAGICPOT_BROWSER_CHILD_PIPE = childEnv.pipe
    env.MAGICPOT_BROWSER_CHILD_NONCE = childEnv.nonce
    env.MAGICPOT_BROWSER_CHILD_PROFILE = childEnv.profile
    env.MAGICPOT_JOB_COMPLETION_NONCE = childEnv.completionNonce
    return env
  }

  const launch = (childEnv: BrowserChildEnvInput): BrowserProcessSession => {
    validateLaunchContext(childEnv)
    if (!path.isAbsolute(execPath)) throw new Error('Browser helper executable is unavailable.')
    if (!packaged && (typeof appRoot !== 'string' || !path.isAbsolute(appRoot)))
      throw new Error('Browser helper launch root is unavailable.')
    const helper = validateHelper(deps.resolveHelper())
    const helperArgs = [
      BROWSER_HELPER_CHILD_STDIO_NUL_FLAG,
      BROWSER_HELPER_MEMORY_BYTES,
      BROWSER_HELPER_CPU_MS,
      BROWSER_HELPER_MAX_PROCESSES,
      '--',
      execPath,
      ...(packaged ? [] : [appRoot as string]),
      BROWSER_HELPER_CHILD_FLAG
    ]
    const env = buildEnv(childEnv)
    let child: BrowserChildProcessLike
    try {
      child = deps.spawn(helper.helperPath, helperArgs, {
        shell: false,
        windowsHide: true,
        env,
        stdio: ['ignore', 'pipe', 'pipe']
      })
    } catch (error) {
      throw new Error('Browser helper spawn failed.', { cause: error })
    }
    const pid =
      typeof child.pid === 'number' && Number.isSafeInteger(child.pid) ? child.pid : undefined
    let exitResolved = false
    let exitCode: number | null = null
    let signal: string | null = null
    let resolveExit!: () => void
    const exitPromise = new Promise<void>((resolve) => {
      resolveExit = resolve
    })
    const markExit = (code: unknown, sig: unknown): void => {
      if (exitResolved) return
      exitResolved = true
      exitCode = typeof code === 'number' ? code : null
      signal = typeof sig === 'string' ? sig : null
      resolveExit()
    }
    child.once('exit', markExit)
    let closeArrived = false
    let resolveClose!: () => void
    const closePromise = new Promise<void>((resolve) => {
      resolveClose = resolve
    })
    child.once('close', () => {
      closeArrived = true
      resolveClose()
    })
    child.on('error', () => {
      // Spawn failures without a PID never emit 'exit'; mark the helper gone so close can finish.
      if (!exitResolved && pid === undefined) markExit(null, null)
    })
    let nativeEmpty = false
    let stderrCarry = ''
    let stdoutBytes = 0
    let stderrBytes = 0
    let stdoutDestroyed = false
    let stderrDestroyed = false
    const stdout = child.stdout
    if (stdout !== undefined) {
      stdout.on('error', () => undefined)
      stdout.on('data', (chunk: unknown) => {
        stdoutBytes += byteLength(chunk)
        if (stdoutBytes > BROWSER_PROCESS_STDIO_LIMIT_BYTES && !stdoutDestroyed) {
          stdoutDestroyed = true
          try {
            stdout.destroy?.()
          } catch {
            /* bounded read end already gone */
          }
        }
      })
    }
    const stderr = child.stderr
    const receipt = `MAGICPOT_JOB_EMPTY ${childEnv.completionNonce}`
    if (stderr !== undefined) {
      stderr.on('error', () => undefined)
      stderr.on('data', (chunk: unknown) => {
        stderrBytes += byteLength(chunk)
        stderrCarry += chunkText(chunk)
        let at: number
        while ((at = stderrCarry.indexOf('\n')) >= 0) {
          const line = stderrCarry.slice(0, at).trim()
          stderrCarry = stderrCarry.slice(at + 1)
          if (line === receipt) nativeEmpty = true
        }
        if (stderrCarry.length > BROWSER_PROCESS_STDERR_CARRY_BYTES)
          stderrCarry = stderrCarry.slice(-512)
        if (stderrBytes > BROWSER_PROCESS_STDIO_LIMIT_BYTES && !stderrDestroyed) {
          stderrDestroyed = true
          stderrCarry = ''
          try {
            stderr.destroy?.()
          } catch {
            /* bounded read end already gone */
          }
        }
      })
    }

    const waitExitOrTimeout = (ms: number): Promise<boolean> =>
      new Promise<boolean>((resolve) => {
        if (exitResolved) {
          resolve(true)
          return
        }
        let settled = false
        const timer = setTimer(() => {
          if (settled) return
          settled = true
          resolve(false)
        }, ms)
        void exitPromise.then(() => {
          if (settled) return
          settled = true
          clearTimer(timer)
          resolve(true)
        })
      })

    const waitCloseOrTimeout = (ms: number): Promise<boolean> =>
      new Promise<boolean>((resolve) => {
        if (closeArrived) {
          resolve(true)
          return
        }
        let settled = false
        const timer = setTimer(() => {
          if (settled) return
          settled = true
          resolve(false)
        }, ms)
        void closePromise.then(() => {
          if (settled) return
          settled = true
          clearTimer(timer)
          resolve(true)
        })
      })

    const destroyReadEnds = (): void => {
      for (const stream of [child.stdout, child.stderr]) {
        if (stream === undefined) continue
        try {
          stream.destroy?.()
        } catch {
          /* read end already gone */
        }
      }
      stderrCarry = ''
    }

    let closing: Promise<BrowserCloseResult> | undefined
    let abortGrace: (() => void) | null = null
    let killRequested = false

    const waitGraceInterruptible = (): Promise<'exited' | 'timeout' | 'kill'> =>
      new Promise((resolve) => {
        if (exitResolved) {
          resolve('exited')
          return
        }
        if (killRequested) {
          resolve('kill')
          return
        }
        let settled = false
        const timer = setTimer(() => {
          if (settled) return
          settled = true
          abortGrace = null
          resolve('timeout')
        }, BROWSER_PROCESS_GRACE_MS)
        abortGrace = () => {
          if (settled) return
          settled = true
          clearTimer(timer)
          abortGrace = null
          resolve('kill')
        }
        void exitPromise.then(() => {
          if (settled) return
          settled = true
          clearTimer(timer)
          abortGrace = null
          resolve('exited')
        })
      })

    const startClose = (immediateKill: boolean): Promise<BrowserCloseResult> => {
      if (closing !== undefined) return closing
      if (immediateKill) killRequested = true
      // Publish the shared promise before any step runs: requestGracefulClose may synchronously
      // re-enter close()/killNow() (pipe close -> termination listeners), and a re-entrant call
      // must join this close instead of starting a second one.
      let resolveClosing: (result: BrowserCloseResult) => void = () => undefined
      let rejectClosing: (error: unknown) => void = () => undefined
      const current = new Promise<BrowserCloseResult>((resolve, reject) => {
        resolveClosing = resolve
        rejectClosing = reject
      })
      closing = current
      void (async (): Promise<BrowserCloseResult> => {
        let graceful = false
        let killed = false
        let closeTimedOut = false
        let exitTimedOut = false
        if (!immediateKill) {
          // (1) Ask the child to close gracefully, then wait at most 5s for the helper exit event.
          try {
            const request = deps.requestGracefulClose()
            if (isPromiseLike(request)) void Promise.resolve(request).catch(() => undefined)
          } catch {
            /* A failed close request still proceeds through the grace deadline and kill path. */
          }
          const graceOutcome = await waitGraceInterruptible()
          if (graceOutcome === 'exited') graceful = true
        }
        if (!graceful) {
          // (2) Kill only our own helper PID, at most once.
          if (!exitResolved && pid !== undefined) {
            killed = true
            try {
              deps.killProcess(pid)
            } catch {
              /* bounded exit wait and the probe still decide the outcome */
            }
          }
          // (3) Wait for the helper's 'exit' event, bounded to 5s after kill; never kill twice.
          const exitedAfterKill = await waitExitOrTimeout(BROWSER_PROCESS_KILL_EXIT_TIMEOUT_MS)
          if (!exitedAfterKill) {
            exitTimedOut = true
            closeTimedOut = true
            destroyReadEnds()
          }
        }
        if (!exitTimedOut) {
          // Short wait for stdio 'close' after exit; close is never the completion signal.
          const closeSeen = await waitCloseOrTimeout(BROWSER_PROCESS_CLOSE_EVENT_GRACE_MS)
          if (!closeSeen) {
            closeTimedOut = true
            destroyReadEnds()
          }
        }
        // (4) Poll the injected exit-status probe for up to 3s.
        let survivors: number[] = []
        const deadline = now() + BROWSER_PROCESS_TREE_EXIT_TIMEOUT_MS
        for (;;) {
          try {
            const probed = await deps.probeSurvivors(pid)
            survivors = probed.map((value) => value)
          } catch {
            survivors = survivors.length > 0 ? survivors : [pid ?? -1]
            break
          }
          if (survivors.length === 0) break
          const remaining = deadline - now()
          if (remaining <= 0) break
          await delay(Math.min(BROWSER_PROCESS_TREE_PROBE_INTERVAL_MS, remaining))
        }
        return Object.freeze({
          graceful,
          killed,
          exitCode,
          signal,
          nativeEmpty,
          closeTimedOut,
          exitTimedOut,
          survivors: Object.freeze(survivors)
        })
      })().then(resolveClosing, rejectClosing)
      return current
    }

    const close = (): Promise<BrowserCloseResult> => startClose(false)
    const killNow = (): Promise<BrowserCloseResult> => {
      if (closing === undefined) return startClose(true)
      // Set even before the grace wait has begun (a re-entrant call from requestGracefulClose);
      // the flag is only read when the grace wait starts, so setting it later is harmless.
      killRequested = true
      if (abortGrace !== null) {
        const abort = abortGrace
        abort()
      }
      return closing
    }
    const exited = (): boolean => exitResolved && nativeEmpty

    return Object.freeze({ pid, close, exited, killNow })
  }

  return Object.freeze({ launch })
}
