import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import {
  WINDOWS_COMMAND_JOB_CAPABILITY,
  resolveCapableWindowsCommandJobHelper
} from '../magicAgentPlatform2/toolHost/windowsJobObjectConfinement'
import {
  BROWSER_HELPER_CHILD_FLAG,
  BROWSER_HELPER_CHILD_STDIO_NUL_FLAG,
  BROWSER_PROCESS_CLOSE_EVENT_GRACE_MS,
  BROWSER_PROCESS_GRACE_MS,
  BROWSER_PROCESS_KILL_EXIT_TIMEOUT_MS,
  BROWSER_PROCESS_STDIO_LIMIT_BYTES,
  BROWSER_PROCESS_TREE_EXIT_TIMEOUT_MS,
  createBrowserProcessLauncher,
  createHelperSurvivorProbe,
  probeBrowserHelperSupportsNul,
  resolveBrowserHelper,
  type BrowserChildProcessLike,
  type BrowserCloseResult,
  type BrowserHelperProbeProcess,
  type BrowserHelperProbeSpawn,
  type BrowserProcessLauncherDeps,
  type BrowserProcessSession
} from './agentThreadBrowserProcess'

const NONCE = 'a'.repeat(64)
const COMPLETION_NONCE = 'd'.repeat(64)
const PIPE = String.raw`\\.\pipe\magicpot-browser-` + 'e'.repeat(32)
const HELPER = { helperPath: 'C:/helper/magicpot-command-job.exe', sha256: 'c'.repeat(64) }
const CHILD_ENV = {
  pipe: PIPE,
  nonce: NONCE,
  profile: 'C:/browser-profile',
  completionNonce: COMPLETION_NONCE
}

class FakeStream extends EventEmitter {
  destroy = vi.fn()
}

class FakeChild extends EventEmitter implements BrowserChildProcessLike {
  pid?: number = 4242
  stdout = new FakeStream()
  stderr = new FakeStream()
}

const createClock = () => {
  let time = 0
  let nextId = 1
  let timers: { id: number; at: number; fn: () => void }[] = []
  const flush = async (rounds = 20): Promise<void> => {
    for (let index = 0; index < rounds; index += 1) await Promise.resolve()
  }
  const advance = async (ms: number): Promise<void> => {
    const target = time + ms
    for (;;) {
      await flush()
      const due = timers
        .filter((timer) => timer.at <= target)
        .sort((left, right) => left.at - right.at)[0]
      if (due === undefined) break
      timers = timers.filter((timer) => timer !== due)
      time = due.at
      due.fn()
      await flush()
    }
    time = target
    await flush()
  }
  return {
    now: () => time,
    setTimeout: (fn: () => void, ms: number): unknown => {
      const timer = { id: nextId++, at: time + ms, fn }
      timers.push(timer)
      return timer.id
    },
    clearTimeout: (handle: unknown): void => {
      timers = timers.filter((timer) => timer.id !== handle)
    },
    advance,
    flush,
    pendingCount: () => timers.length
  }
}

const setup = (overrides: Partial<BrowserProcessLauncherDeps> = {}) => {
  const clock = createClock()
  const child = new FakeChild()
  const spawn = vi.fn(() => child as unknown as BrowserChildProcessLike)
  const requestGracefulClose = vi.fn()
  const killProcess = vi.fn((_pid: number) => undefined)
  const probeSurvivors = vi.fn(async (_pid: number | undefined) => [] as number[])
  const resolveHelper = vi.fn(() => HELPER)
  const deps: BrowserProcessLauncherDeps = {
    spawn,
    killProcess,
    probeSurvivors,
    requestGracefulClose,
    resolveHelper,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    execPath: 'C:/electron/electron.exe',
    packaged: false,
    appRoot: 'C:/app-root',
    baseEnv: {
      SystemRoot: 'C:/Windows',
      WINDIR: 'C:/Windows',
      TEMP: 'C:/Temp',
      TMP: 'C:/Temp',
      PATH: 'C:/should-not-leak',
      SECRET_TOKEN: 'hidden'
    },
    ...overrides
  }
  return {
    clock,
    child,
    spawn,
    killProcess,
    probeSurvivors,
    requestGracefulClose,
    resolveHelper,
    launcher: createBrowserProcessLauncher(deps),
    deps
  }
}

// The launcher drives the Windows-only command-job helper with Windows paths; like the HTML
// process launcher (agentThreadHtmlProcess.test.ts), it is tested on Windows only.
const describeOnWindows = describe.runIf(process.platform === 'win32')

describeOnWindows('browser child process launcher skeleton (B4a)', () => {
  it('spawns the helper with the exact argv/env/stdio contract', () => {
    const h = setup()
    const session = h.launcher.launch(CHILD_ENV)
    expect(session.pid).toBe(4242)
    expect(h.spawn).toHaveBeenCalledOnce()
    const [command, args, options] = h.spawn.mock.calls[0] as unknown as [
      string,
      string[],
      { shell: boolean; windowsHide: boolean; env: NodeJS.ProcessEnv; stdio: string[] }
    ]
    expect(command).toBe(HELPER.helperPath)
    expect(args).toEqual([
      BROWSER_HELPER_CHILD_STDIO_NUL_FLAG,
      '2147483648',
      '60000',
      '32',
      '--',
      'C:/electron/electron.exe',
      'C:/app-root',
      BROWSER_HELPER_CHILD_FLAG
    ])
    expect(options.shell).toBe(false)
    expect(options.windowsHide).toBe(true)
    expect(options.stdio).toEqual(['ignore', 'pipe', 'pipe'])
    expect(options.env).toEqual({
      SystemRoot: 'C:/Windows',
      WINDIR: 'C:/Windows',
      TEMP: 'C:/Temp',
      TMP: 'C:/Temp',
      MAGICPOT_BROWSER_CHILD_PIPE: PIPE,
      MAGICPOT_BROWSER_CHILD_NONCE: NONCE,
      MAGICPOT_BROWSER_CHILD_PROFILE: 'C:/browser-profile',
      MAGICPOT_JOB_COMPLETION_NONCE: COMPLETION_NONCE
    })
    expect(options.env.PATH).toBeUndefined()
    expect(options.env.SECRET_TOKEN).toBeUndefined()
    // Packaged builds omit the app root argument.
    const packaged = setup({ packaged: true })
    packaged.launcher.launch(CHILD_ENV)
    const packagedCall = packaged.spawn.mock.calls[0] as unknown as [string, string[]]
    const packagedArgs = packagedCall[1]
    expect(packagedArgs).toEqual([
      BROWSER_HELPER_CHILD_STDIO_NUL_FLAG,
      '2147483648',
      '60000',
      '32',
      '--',
      'C:/electron/electron.exe',
      BROWSER_HELPER_CHILD_FLAG
    ])
  })

  it('validates helper resolution and launch contract before spawning', () => {
    expect(() => setup({ resolveHelper: () => null }).launcher.launch(CHILD_ENV)).toThrow(
      'Browser helper resolution is unavailable.'
    )
    expect(() =>
      setup({
        resolveHelper: () => ({ helperPath: 'relative.exe', sha256: 'c'.repeat(64) })
      }).launcher.launch(CHILD_ENV)
    ).toThrow('Browser helper resolution is unavailable.')
    expect(() =>
      setup({
        resolveHelper: () => ({ helperPath: 'C:/helper/h.exe', sha256: 'bad' })
      }).launcher.launch(CHILD_ENV)
    ).toThrow('Browser helper resolution is unavailable.')
    for (const [badEnv, message] of [
      [
        { ...CHILD_ENV, pipe: String.raw`\\.\pipe\magicpot-html-` + 'e'.repeat(32) },
        'Invalid browser child pipe.'
      ],
      [{ ...CHILD_ENV, nonce: 'a'.repeat(63) }, 'Invalid browser child nonce.'],
      [{ ...CHILD_ENV, profile: 'relative-profile' }, 'Invalid browser child profile.'],
      [{ ...CHILD_ENV, completionNonce: 'd'.repeat(63) }, 'Invalid browser job completion nonce.']
    ] as const) {
      const h = setup()
      expect(() => h.launcher.launch(badEnv)).toThrow(message)
      expect(h.spawn).not.toHaveBeenCalled()
    }
    const noRoot = setup({ appRoot: undefined })
    expect(() => noRoot.launcher.launch(CHILD_ENV)).toThrow(
      'Browser helper launch root is unavailable.'
    )
  })

  it('closes gracefully inside the 5s grace and reads the receipt across stderr chunks', async () => {
    const h = setup()
    const session = h.launcher.launch(CHILD_ENV)
    const closing = session.close()
    expect(h.requestGracefulClose).toHaveBeenCalledOnce()
    const receipt = `MAGICPOT_JOB_EMPTY ${COMPLETION_NONCE}\n`
    h.child.stderr.emit('data', Buffer.from(receipt.slice(0, 20)))
    h.child.stderr.emit('data', Buffer.from(receipt.slice(20)))
    h.child.emit('exit', 0, null)
    h.child.emit('close')
    const result = await closing
    expect(result).toEqual({
      graceful: true,
      killed: false,
      exitCode: 0,
      signal: null,
      nativeEmpty: true,
      closeTimedOut: false,
      exitTimedOut: false,
      survivors: []
    })
    expect(h.killProcess).not.toHaveBeenCalled()
    expect(h.child.stdout.destroy).not.toHaveBeenCalled()
    expect(h.child.stderr.destroy).not.toHaveBeenCalled()
    expect(h.probeSurvivors).toHaveBeenCalledOnce()
  })

  it('ignores a receipt with the wrong nonce', async () => {
    const h = setup()
    const session = h.launcher.launch(CHILD_ENV)
    const closing = session.close()
    h.child.stderr.emit('data', Buffer.from(`MAGICPOT_JOB_EMPTY ${'f'.repeat(64)}\n`))
    h.child.emit('exit', 0, null)
    h.child.emit('close')
    const result = await closing
    expect(result.nativeEmpty).toBe(false)
  })

  it('kills only its own helper PID once after the 5s deadline, then waits for exit', async () => {
    const h = setup()
    const session = h.launcher.launch(CHILD_ENV)
    const closing = session.close()
    await h.clock.advance(BROWSER_PROCESS_GRACE_MS - 1)
    expect(h.killProcess).not.toHaveBeenCalled()
    await h.clock.advance(1)
    expect(h.killProcess).toHaveBeenCalledOnce()
    expect(h.killProcess).toHaveBeenCalledWith(4242)
    let settled = false
    void closing.then(() => {
      settled = true
    })
    await h.clock.flush()
    expect(settled).toBe(false)
    h.child.emit('exit', 3, null)
    h.child.emit('close')
    const result = await closing
    expect(result).toEqual({
      graceful: false,
      killed: true,
      exitCode: 3,
      signal: null,
      nativeEmpty: false,
      closeTimedOut: false,
      exitTimedOut: false,
      survivors: []
    })
    expect(h.killProcess).toHaveBeenCalledOnce()
  })

  it('does not wait for stdio close after exit: destroys own read ends and marks closeTimedOut', async () => {
    const h = setup()
    const session = h.launcher.launch(CHILD_ENV)
    const closing = session.close()
    h.child.emit('exit', 0, 'SIGTERM')
    await h.clock.advance(BROWSER_PROCESS_CLOSE_EVENT_GRACE_MS - 1)
    expect(h.child.stdout.destroy).not.toHaveBeenCalled()
    await h.clock.advance(1)
    const result = await closing
    expect(result).toEqual({
      graceful: true,
      killed: false,
      exitCode: 0,
      signal: 'SIGTERM',
      nativeEmpty: false,
      closeTimedOut: true,
      exitTimedOut: false,
      survivors: []
    })
    expect(h.child.stdout.destroy).toHaveBeenCalledOnce()
    expect(h.child.stderr.destroy).toHaveBeenCalledOnce()
    // A late close event after completion changes nothing and does not trigger a second kill.
    h.child.emit('close')
    expect(h.killProcess).not.toHaveBeenCalled()
  })

  it('bounds the post-kill exit wait: kill once, exitTimedOut, destroy reads, then probe survivors', async () => {
    const h = setup()
    h.probeSurvivors.mockImplementation(async () => [5555])
    const session = h.launcher.launch(CHILD_ENV)
    const closing = session.close()
    await h.clock.advance(BROWSER_PROCESS_GRACE_MS)
    expect(h.killProcess).toHaveBeenCalledOnce()
    expect(h.child.stdout.destroy).not.toHaveBeenCalled()
    let settled = false
    void closing.then(() => {
      settled = true
    })
    await h.clock.advance(BROWSER_PROCESS_KILL_EXIT_TIMEOUT_MS - 1)
    await h.clock.flush()
    expect(settled).toBe(false)
    expect(h.child.stdout.destroy).not.toHaveBeenCalled()
    await h.clock.advance(1)
    expect(h.child.stdout.destroy).toHaveBeenCalledOnce()
    expect(h.child.stderr.destroy).toHaveBeenCalledOnce()
    await h.clock.advance(BROWSER_PROCESS_TREE_EXIT_TIMEOUT_MS)
    const result = await closing
    expect(result).toEqual({
      graceful: false,
      killed: true,
      exitCode: null,
      signal: null,
      nativeEmpty: false,
      closeTimedOut: true,
      exitTimedOut: true,
      survivors: [5555]
    })
    expect(h.killProcess).toHaveBeenCalledOnce()
    expect(h.killProcess).toHaveBeenCalledWith(4242)
    expect(h.clock.now()).toBe(
      BROWSER_PROCESS_GRACE_MS +
        BROWSER_PROCESS_KILL_EXIT_TIMEOUT_MS +
        BROWSER_PROCESS_TREE_EXIT_TIMEOUT_MS
    )
  })

  it('still returns within bounds when killProcess throws and exit never arrives', async () => {
    const h = setup()
    h.killProcess.mockImplementation(() => {
      throw new Error('access denied')
    })
    h.probeSurvivors.mockImplementation(async () => [7777])
    const session = h.launcher.launch(CHILD_ENV)
    const closing = session.close()
    await h.clock.advance(
      BROWSER_PROCESS_GRACE_MS +
        BROWSER_PROCESS_KILL_EXIT_TIMEOUT_MS +
        BROWSER_PROCESS_TREE_EXIT_TIMEOUT_MS
    )
    const result = await closing
    expect(result).toEqual({
      graceful: false,
      killed: true,
      exitCode: null,
      signal: null,
      nativeEmpty: false,
      closeTimedOut: true,
      exitTimedOut: true,
      survivors: [7777]
    })
    expect(h.killProcess).toHaveBeenCalledOnce()
    expect(h.child.stdout.destroy).toHaveBeenCalledOnce()
    expect(h.child.stderr.destroy).toHaveBeenCalledOnce()
  })

  it('polls the exit-status probe up to 3s and reports survivors', async () => {
    const h = setup()
    h.probeSurvivors.mockImplementation(async () => [9001])
    const session = h.launcher.launch(CHILD_ENV)
    const closing = session.close()
    h.child.emit('exit', 0, null)
    h.child.emit('close')
    await h.clock.advance(BROWSER_PROCESS_TREE_EXIT_TIMEOUT_MS)
    const result = await closing
    expect(result.survivors).toEqual([9001])
    expect(result.killed).toBe(false)
    expect(result.graceful).toBe(true)
    expect(h.probeSurvivors.mock.calls.length).toBeGreaterThan(1)
    expect(h.probeSurvivors).toHaveBeenCalledWith(4242)
  })

  it('stops probing as soon as the process tree reports exited', async () => {
    const h = setup()
    let calls = 0
    h.probeSurvivors.mockImplementation(async () => {
      calls += 1
      return calls < 3 ? [9001] : []
    })
    const session = h.launcher.launch(CHILD_ENV)
    const closing = session.close()
    h.child.emit('exit', 0, null)
    h.child.emit('close')
    await h.clock.advance(500)
    const result = await closing
    expect(result.survivors).toEqual([])
    expect(calls).toBe(3)
    expect(h.clock.now()).toBeLessThan(BROWSER_PROCESS_TREE_EXIT_TIMEOUT_MS)
  })

  it('is idempotent: repeated close keeps one grace request, one kill and one probe run', async () => {
    const h = setup()
    h.probeSurvivors.mockImplementation(async () => [1234])
    const session = h.launcher.launch(CHILD_ENV)
    const first = session.close()
    const second = session.close()
    expect(second).toBe(first)
    await h.clock.advance(BROWSER_PROCESS_GRACE_MS)
    expect(h.killProcess).toHaveBeenCalledOnce()
    h.child.emit('exit', 1, null)
    h.child.emit('close')
    await h.clock.advance(BROWSER_PROCESS_TREE_EXIT_TIMEOUT_MS)
    const result = await first
    expect(result.killed).toBe(true)
    expect(result.survivors).toEqual([1234])
    expect(await session.close()).toBe(result)
    expect(h.requestGracefulClose).toHaveBeenCalledOnce()
    expect(h.killProcess).toHaveBeenCalledOnce()
    const probeCalls = h.probeSurvivors.mock.calls.length
    await session.close()
    expect(h.probeSurvivors.mock.calls.length).toBe(probeCalls)
  })

  it('throws when spawn fails', () => {
    const h = setup({
      spawn: vi.fn(() => {
        throw new Error('boom')
      }) as unknown as BrowserProcessLauncherDeps['spawn']
    })
    expect(() => h.launcher.launch(CHILD_ENV)).toThrow('Browser helper spawn failed.')
    expect(h.requestGracefulClose).not.toHaveBeenCalled()
    expect(h.killProcess).not.toHaveBeenCalled()
  })

  it('bounds stderr and stdout reads and destroys each read end at most once', async () => {
    const h = setup()
    const session = h.launcher.launch(CHILD_ENV)
    const chunk = Buffer.alloc(Math.floor(BROWSER_PROCESS_STDIO_LIMIT_BYTES / 2) + 16, 0x78)
    h.child.stderr.emit('data', chunk)
    expect(h.child.stderr.destroy).not.toHaveBeenCalled()
    h.child.stderr.emit('data', chunk)
    expect(h.child.stderr.destroy).toHaveBeenCalledOnce()
    h.child.stderr.emit('data', chunk)
    expect(h.child.stderr.destroy).toHaveBeenCalledOnce()
    h.child.stdout.emit('data', Buffer.alloc(BROWSER_PROCESS_STDIO_LIMIT_BYTES + 1, 0x79))
    expect(h.child.stdout.destroy).toHaveBeenCalledOnce()
    h.child.stdout.emit('data', Buffer.alloc(16, 0x79))
    expect(h.child.stdout.destroy).toHaveBeenCalledOnce()
    const closing = session.close()
    h.child.emit('exit', 0, null)
    h.child.emit('close')
    const result = await closing
    expect(result.nativeEmpty).toBe(false)
    expect(result.graceful).toBe(true)
  })
})

class FakeProbe extends EventEmitter {
  stdout = new EventEmitter()
  kill = vi.fn()
}

const fakeProbeSpawn = (probe: FakeProbe) =>
  vi.fn(() => probe as unknown as BrowserHelperProbeProcess) as unknown as BrowserHelperProbeSpawn

const makeCapableDeps = (manifestSha: string, capabilityOutput: string) => {
  const binary = Buffer.from('fake-helper-binary')
  return {
    binary,
    actualSha: createHash('sha256').update(binary).digest('hex'),
    fileOps: {
      realpath: (value: string) => value,
      isFile: () => true,
      read: (value: string, encoding?: BufferEncoding) => {
        if (value.endsWith('.sha256')) {
          const text = `${manifestSha}\n`
          return encoding === undefined ? Buffer.from(text) : text
        }
        return binary
      }
    },
    probeCapability: async () => capabilityOutput
  }
}

describeOnWindows('browser helper resolver (B4b)', () => {
  it('resolves helper through capability, sha and --supports child-stdio-nul', async () => {
    const resolveCapableHelper = vi.fn(async () => HELPER.helperPath)
    const readHelperSha256 = vi.fn(() => HELPER.sha256)
    const probeSupportsNul = vi.fn(async () => true)
    const result = await resolveBrowserHelper({
      resolveCapableHelper,
      readHelperSha256,
      probeSupportsNul
    })
    expect(result).toEqual({ helperPath: HELPER.helperPath, sha256: HELPER.sha256 })
    expect(resolveCapableHelper).toHaveBeenCalledOnce()
    expect(readHelperSha256).toHaveBeenCalledWith(HELPER.helperPath)
    expect(probeSupportsNul).toHaveBeenCalledWith(HELPER.helperPath)
  })

  it('uses resolveCapableWindowsCommandJobHelper and rejects sha and capability mismatches', async () => {
    const candidate = 'C:/fake/helper.exe'
    // Success with the real capable-helper resolver (correct manifest sha + v2 capability).
    const ok = makeCapableDeps('', WINDOWS_COMMAND_JOB_CAPABILITY)
    const okDeps = makeCapableDeps(ok.actualSha, WINDOWS_COMMAND_JOB_CAPABILITY)
    const probeSupportsNul = vi.fn(async () => true)
    const resolved = await resolveBrowserHelper({
      resolveCapableHelper: () =>
        resolveCapableWindowsCommandJobHelper({
          candidates: [candidate],
          fileOps: okDeps.fileOps,
          probe: okDeps.probeCapability
        }),
      readHelperSha256: () => okDeps.actualSha,
      probeSupportsNul
    })
    expect(resolved).toEqual({ helperPath: candidate, sha256: okDeps.actualSha })
    expect(probeSupportsNul).toHaveBeenCalledOnce()

    // SHA mismatch: the manifest no longer matches the helper binary.
    const badSha = makeCapableDeps('e'.repeat(64), WINDOWS_COMMAND_JOB_CAPABILITY)
    const shaProbe = vi.fn(async () => true)
    expect(
      await resolveBrowserHelper({
        resolveCapableHelper: () =>
          resolveCapableWindowsCommandJobHelper({
            candidates: [candidate],
            fileOps: badSha.fileOps,
            probe: badSha.probeCapability
          }),
        readHelperSha256: () => badSha.actualSha,
        probeSupportsNul: shaProbe
      })
    ).toBeUndefined()
    expect(shaProbe).not.toHaveBeenCalled()

    // Capability mismatch: helper answers something other than v2.
    const badCapability = makeCapableDeps('', 'magicpot-command-job:other')
    const capDeps = makeCapableDeps(badCapability.actualSha, 'magicpot-command-job:other')
    const capProbe = vi.fn(async () => true)
    expect(
      await resolveBrowserHelper({
        resolveCapableHelper: () =>
          resolveCapableWindowsCommandJobHelper({
            candidates: [candidate],
            fileOps: capDeps.fileOps,
            probe: capDeps.probeCapability
          }),
        readHelperSha256: () => capDeps.actualSha,
        probeSupportsNul: capProbe
      })
    ).toBeUndefined()
    expect(capProbe).not.toHaveBeenCalled()
  })

  it('returns unavailable when supports probe fails, throws, times out or sha manifest is invalid', async () => {
    const base = {
      resolveCapableHelper: async () => HELPER.helperPath,
      readHelperSha256: () => HELPER.sha256
    }
    expect(
      await resolveBrowserHelper({ ...base, probeSupportsNul: async () => false })
    ).toBeUndefined()
    expect(
      await resolveBrowserHelper({
        ...base,
        probeSupportsNul: async () => {
          throw new Error('probe failed')
        }
      })
    ).toBeUndefined()
    expect(
      await resolveBrowserHelper({ ...base, readHelperSha256: () => undefined })
    ).toBeUndefined()
    expect(await resolveBrowserHelper({ ...base, readHelperSha256: () => 'bad' })).toBeUndefined()
    expect(
      await resolveBrowserHelper({
        resolveCapableHelper: async () => undefined,
        readHelperSha256: () => HELPER.sha256,
        probeSupportsNul: async () => true
      })
    ).toBeUndefined()
    expect(
      await resolveBrowserHelper({
        resolveCapableHelper: async () => {
          throw new Error('resolve failed')
        },
        readHelperSha256: () => HELPER.sha256,
        probeSupportsNul: async () => true
      })
    ).toBeUndefined()
  })

  it('probes --supports child-stdio-nul without shell and accepts only the exact fixed line', async () => {
    const probe = new FakeProbe()
    const spawnProcess = fakeProbeSpawn(probe)
    const pending = probeBrowserHelperSupportsNul('C:/helper/h.exe', spawnProcess)
    expect(spawnProcess).toHaveBeenCalledWith(
      'C:/helper/h.exe',
      ['--supports', 'child-stdio-nul'],
      { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
    )
    probe.stdout.emit('data', Buffer.from('magicpot-command-job:child-stdio-nul\n'))
    probe.emit('close', 0)
    await expect(pending).resolves.toBe(true)

    for (const [output, code] of [
      ['magicpot-command-job:child-stdio-nul', 1],
      ['magicpot-command-job:other', 0],
      ['', 0]
    ] as const) {
      const bad = new FakeProbe()
      const pendingBad = probeBrowserHelperSupportsNul('C:/helper/h.exe', fakeProbeSpawn(bad))
      if (output !== '') bad.stdout.emit('data', Buffer.from(output))
      bad.emit('close', code)
      await expect(pendingBad).resolves.toBe(false)
    }
    const errored = new FakeProbe()
    const pendingError = probeBrowserHelperSupportsNul('C:/helper/h.exe', fakeProbeSpawn(errored))
    errored.emit('error')
    await expect(pendingError).resolves.toBe(false)
  })

  it('fails the supports probe on oversized output and timeout, killing only the probe child', async () => {
    const oversized = new FakeProbe()
    const pendingOversized = probeBrowserHelperSupportsNul(
      'C:/helper/h.exe',
      fakeProbeSpawn(oversized)
    )
    oversized.stdout.emit('data', Buffer.alloc(1025, 0x78))
    await expect(pendingOversized).resolves.toBe(false)
    expect(oversized.kill).toHaveBeenCalledOnce()

    vi.useFakeTimers()
    try {
      const timed = new FakeProbe()
      const pendingTimed = probeBrowserHelperSupportsNul(
        'C:/helper/h.exe',
        fakeProbeSpawn(timed),
        2000,
        1024
      )
      vi.advanceTimersByTime(1999)
      let settled = false
      void pendingTimed.then(() => {
        settled = true
      })
      await Promise.resolve()
      expect(settled).toBe(false)
      expect(timed.kill).not.toHaveBeenCalled()
      vi.advanceTimersByTime(1)
      await expect(pendingTimed).resolves.toBe(false)
      expect(timed.kill).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })
})

describeOnWindows('B6b-5 launcher patch: exited, killNow and helper survivor probe', () => {
  const receipt = `MAGICPOT_JOB_EMPTY ${COMPLETION_NONCE}
`
  const emitGracefulEnd = (h: ReturnType<typeof setup>): void => {
    h.child.emit('exit', 0, null)
    h.child.emit('close')
  }
  const emitKilledEnd = (h: ReturnType<typeof setup>): void => {
    h.child.emit('exit', 137, null)
    h.child.emit('close')
  }

  it('exited is exit-seen && nativeEmpty, reading both live and monotonic', () => {
    const onlyExit = setup()
    const exitSession = onlyExit.launcher.launch(CHILD_ENV)
    expect(exitSession.exited()).toBe(false)
    onlyExit.child.emit('exit', 0, null)
    expect(exitSession.exited()).toBe(false)

    const onlyReceipt = setup()
    const receiptSession = onlyReceipt.launcher.launch(CHILD_ENV)
    onlyReceipt.child.stderr.emit('data', Buffer.from(receipt))
    expect(receiptSession.exited()).toBe(false)

    const both = setup()
    const bothSession = both.launcher.launch(CHILD_ENV)
    both.child.stderr.emit('data', Buffer.from(receipt))
    both.child.emit('exit', 0, null)
    expect(bothSession.exited()).toBe(true)

    const lateReceipt = setup()
    const lateSession = lateReceipt.launcher.launch(CHILD_ENV)
    lateReceipt.child.emit('exit', 0, null)
    expect(lateSession.exited()).toBe(false)
    lateReceipt.child.stderr.emit('data', Buffer.from(receipt))
    expect(lateSession.exited()).toBe(true)
  })

  it('killNow before close skips grace/quit, kills immediately, and shares the close promise', async () => {
    const h = setup()
    const session = h.launcher.launch(CHILD_ENV)
    expect(session.exited()).toBe(false)
    const killing = session.killNow()
    expect(h.requestGracefulClose).not.toHaveBeenCalled()
    expect(h.killProcess).toHaveBeenCalledTimes(1)
    expect(h.killProcess).toHaveBeenCalledWith(4242)
    expect(session.close()).toBe(killing)
    expect(session.killNow()).toBe(killing)
    emitKilledEnd(h)
    const result = await killing
    expect(h.requestGracefulClose).not.toHaveBeenCalled()
    expect(h.killProcess).toHaveBeenCalledTimes(1)
    expect(result.graceful).toBe(false)
    expect(result.killed).toBe(true)
    expect(result.exitCode).toBe(137)
  })

  it('killNow during grace interrupts the wait immediately and kills once', async () => {
    const h = setup()
    const session = h.launcher.launch(CHILD_ENV)
    const closing = session.close()
    expect(h.requestGracefulClose).toHaveBeenCalledTimes(1)
    await h.clock.advance(1000)
    const killing = session.killNow()
    expect(killing).toBe(closing)
    await h.clock.flush()
    expect(h.killProcess).toHaveBeenCalledTimes(1)
    expect(h.killProcess).toHaveBeenCalledWith(4242)
    emitKilledEnd(h)
    const result = await killing
    expect(h.killProcess).toHaveBeenCalledTimes(1)
    expect(result.graceful).toBe(false)
    expect(result.killed).toBe(true)
  })

  it('a close()/killNow() re-entered from requestGracefulClose joins the same close and kills at once', async () => {
    const inner: Promise<BrowserCloseResult>[] = []
    const holder: { session: BrowserProcessSession | null } = { session: null }
    const reentrant = vi.fn(() => {
      const current = holder.session
      if (current === null) return
      inner.push(current.close(), current.killNow())
    })
    const h = setup({ requestGracefulClose: reentrant })
    const session = h.launcher.launch(CHILD_ENV)
    holder.session = session
    const closing = session.close()
    expect(reentrant).toHaveBeenCalledTimes(1)
    expect(inner).toHaveLength(2)
    expect(inner[0]).toBe(closing)
    expect(inner[1]).toBe(closing)
    await h.clock.flush()
    expect(h.killProcess).toHaveBeenCalledTimes(1)
    emitKilledEnd(h)
    const result = await closing
    expect(reentrant).toHaveBeenCalledTimes(1)
    expect(h.killProcess).toHaveBeenCalledTimes(1)
    expect(result.graceful).toBe(false)
    expect(result.killed).toBe(true)
  })

  it('killNow after grace expired or after close finished returns the same promise without another kill', async () => {
    const expired = setup()
    const expiredSession = expired.launcher.launch(CHILD_ENV)
    const closing = expiredSession.close()
    await expired.clock.advance(BROWSER_PROCESS_GRACE_MS)
    expect(expired.killProcess).toHaveBeenCalledTimes(1)
    const afterGrace = expiredSession.killNow()
    expect(afterGrace).toBe(closing)
    await expired.clock.flush()
    expect(expired.killProcess).toHaveBeenCalledTimes(1)
    emitKilledEnd(expired)
    await closing

    const finished = setup()
    const finishedSession = finished.launcher.launch(CHILD_ENV)
    const done = finishedSession.close()
    emitGracefulEnd(finished)
    const doneResult = await done
    expect(doneResult.graceful).toBe(true)
    expect(doneResult.killed).toBe(false)
    expect(finishedSession.killNow()).toBe(done)
    expect(finished.killProcess).not.toHaveBeenCalled()
  })

  it('killNow preserves killed=false when pid is undefined', async () => {
    const h = setup()
    h.child.pid = undefined
    const session = h.launcher.launch(CHILD_ENV)
    const killing = session.killNow()
    expect(h.killProcess).not.toHaveBeenCalled()
    emitKilledEnd(h)
    const result = await killing
    expect(result.graceful).toBe(false)
    expect(result.killed).toBe(false)
  })

  it('probeSurvivors checks only the helper pid and is fail-closed', () => {
    const calls: { pid: number; signal: 0 }[] = []
    let mode: 'ok' | 'esrch' | 'eperm' | 'other' = 'ok'
    const probe = createHelperSurvivorProbe((pid, signal) => {
      calls.push({ pid, signal })
      if (mode === 'esrch') throw Object.assign(new Error('gone'), { code: 'ESRCH' })
      if (mode === 'eperm') throw Object.assign(new Error('denied'), { code: 'EPERM' })
      if (mode === 'other') throw Object.assign(new Error('other'), { code: 'EINVAL' })
    })
    expect(() => probe(undefined)).toThrow('the browser helper pid is unknown')
    expect(calls).toEqual([])
    mode = 'ok'
    expect(probe(4242)).toEqual([4242])
    expect(calls.at(-1)).toEqual({ pid: 4242, signal: 0 })
    mode = 'esrch'
    expect(probe(4242)).toEqual([])
    mode = 'eperm'
    expect(probe(4242)).toEqual([4242])
    mode = 'other'
    expect(probe(4242)).toEqual([4242])
  })
})
