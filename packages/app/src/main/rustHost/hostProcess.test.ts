import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setTimeout as delay } from 'node:timers/promises'
import { manualTimers } from './__fixtures__/rustHostTestClock'
import { encodeRustHostFrame } from './frames'
import {
  RUST_HOST_CLOSE_GRACE_MS,
  RUST_HOST_HELLO_TIMEOUT_MS,
  RUST_HOST_PING_INTERVAL_MS,
  RUST_HOST_PROGRAM_NAME,
  RUST_HOST_SILENCE_LIMIT_MS,
  RUST_HOST_START_WAIT_MS,
  RustHostProcess,
  defaultTimers,
  rustHostEnvironment,
  rustHostProgramCandidates,
  type RustHostChild,
  type RustHostProcessEvent,
  type RustHostSpawn
} from './hostProcess'
import { RUST_HOST_FRAME_BYTES, RustHostLostError, RustHostMethodError } from './types'

// Real child processes: a busy machine (or a loaded CI runner) must not time these out at the default.
vi.setConfig({ testTimeout: 30_000 })

// A loaded machine starts the fixture program slowly: the hello may take seconds.
const waitUntil = (check: () => void) => vi.waitFor(check, { timeout: 10_000 })

// The program is verified against real files, so this file reads the real file system.
vi.unmock('fs')
vi.unmock('node:fs')

const fixturePath = path.resolve(
  process.cwd(),
  'packages/app/src/main/rustHost/__fixtures__/rustHostFixture.mjs'
)
const programBytes = 'synthetic host program'
let programRoot: string
let program: string
/** Every fixture started by the current test; afterEach ends any that is still alive. */
let liveChildren: ChildProcess[] = []

const writeManifest = (file = program, bytes = programBytes) =>
  fs.writeFileSync(`${file}.sha256`, `${createHash('sha256').update(bytes).digest('hex')}\n`)

type Spawned = { child: ChildProcess; mode: string; spawned: Promise<void>; closed: Promise<void> }

/** The real fixture as a child process, started with the options the process hands to spawn. */
function spawnFixture(mode: () => string) {
  const spawned: Spawned[] = []
  const spawnProcess = vi.fn<RustHostSpawn>((_program, _args, options) => {
    const modeNow = mode()
    const child = spawn(process.execPath, [fixturePath, modeNow], options)
    liveChildren.push(child)
    spawned.push({
      child,
      mode: modeNow,
      spawned: new Promise((resolve) => void child.once('spawn', () => resolve())),
      closed: new Promise((resolve) => void child.once('close', () => resolve()))
    })
    return child as unknown as RustHostChild
  })
  return { spawned, spawnProcess }
}

type Harness = ReturnType<typeof harness>
function harness(
  options: {
    mode?: string | (() => string)
    candidates?: () => string[]
    isPackaged?: () => boolean
  } = {}
) {
  const clock = manualTimers()
  const mode = options.mode
  const fixture = spawnFixture(typeof mode === 'function' ? mode : () => mode ?? 'ok')
  const events: RustHostProcessEvent[] = []
  const host = new RustHostProcess({
    candidates: options.candidates ?? (() => [program]),
    isPackaged: options.isPackaged,
    spawn: fixture.spawnProcess,
    timers: clock.timers,
    report: (event) => {
      events.push(event)
    }
  })
  return { ...fixture, clock, events, host }
}

const hasExited = (child: ChildProcess): boolean =>
  child.exitCode !== null || child.signalCode !== null

beforeEach(() => {
  liveChildren = []
  programRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'magicpot-rust-host-'))
  program = path.join(programRoot, 'bin', 'magicpot-host', RUST_HOST_PROGRAM_NAME)
  fs.mkdirSync(path.dirname(program), { recursive: true })
  fs.writeFileSync(program, programBytes)
  writeManifest()
})
/** Ends every fixture the test left alive, so a wedged one never holds the test run. */
afterEach(async () => {
  for (const child of liveChildren.splice(0)) {
    if (hasExited(child)) continue
    const closed = new Promise<void>((resolve) => void child.once('close', () => resolve()))
    child.kill()
    await closed
  }
  fs.rmSync(programRoot, { recursive: true, force: true })
})

describe('program candidates and environment', () => {
  it('lists the installed program, and in a checkout also the built one, never for a packaged app', () => {
    const installed = path.join(
      path.dirname(process.execPath),
      'bin',
      'magicpot-host',
      RUST_HOST_PROGRAM_NAME
    )
    const built = path.join(
      process.cwd(),
      'packages',
      'runtime-assets',
      'resources',
      'bin',
      'magicpot-host',
      RUST_HOST_PROGRAM_NAME
    )
    expect(rustHostProgramCandidates(true)).toEqual([installed])
    expect(rustHostProgramCandidates(false)).toEqual([installed, built])
    if (process.platform === 'win32') expect(RUST_HOST_PROGRAM_NAME).toBe('magicpot-host.exe')
  })

  it('hands the program a fixed environment with only the Windows roots it needs', () => {
    expect(
      rustHostEnvironment({
        SystemRoot: 'C:\\Windows',
        WINDIR: 'C:\\Windows',
        PATH: 'x',
        LANG: 'xx'
      })
    ).toEqual({
      LANG: 'C',
      SystemRoot: 'C:\\Windows',
      WINDIR: 'C:\\Windows'
    })
    expect(rustHostEnvironment({})).toEqual({ LANG: 'C' })
  })
})

describe('start', () => {
  it('spawns the verified program with the fixed options and settles after a correct hello', async () => {
    const { host, spawnProcess, spawned, events, clock } = harness({ mode: 'chunked-hello' })
    await expect(host.start()).resolves.toBeUndefined()
    const expectedEnv: Record<string, string> = { LANG: 'C' }
    for (const key of ['SystemRoot', 'WINDIR'])
      if (process.env[key]) expectedEnv[key] = process.env[key]!
    expect(spawnProcess).toHaveBeenCalledWith(program, [], {
      env: expectedEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      cwd: path.dirname(program),
      shell: false
    })
    expect(host.isRunning).toBe(true)
    expect(host.helloInfo).toEqual({
      version: '0.0.0-fixture',
      methods: ['customSkill.batchSave', 'qapp.list', 'targetScheme.list']
    })
    expect(events).toEqual([{ type: 'started', version: '0.0.0-fixture', methodCount: 3 }])
    // The hello deadline is gone once the hello is in: a late timer cannot end a running process.
    expect(clock.pending()).toEqual([])
    await host.close()
    expect(hasExited(spawned[0].child)).toBe(true)
  })

  it('accepts a hello that comes well after the start', async () => {
    const { host, clock } = harness({ mode: 'hello-late' })
    const started = host.start()
    let settled = false
    void started.then(() => {
      settled = true
    })
    await delay(50)
    expect(settled).toBe(false)
    expect(clock.pending()).toEqual([RUST_HOST_HELLO_TIMEOUT_MS, RUST_HOST_START_WAIT_MS])
    await expect(started).resolves.toBeUndefined()
    expect(host.isRunning).toBe(true)
    expect(host.isStarting).toBe(false)
    // Both clocks ended with the hello.
    expect(clock.pending()).toEqual([])
    await host.close()
  })

  it('refuses a missing program without starting anything', async () => {
    const { host, spawnProcess, events } = harness({
      candidates: () => [path.join(programRoot, 'elsewhere', RUST_HOST_PROGRAM_NAME)]
    })
    await expect(host.start()).rejects.toMatchObject({ reason: 'not-found' })
    expect(spawnProcess).not.toHaveBeenCalled()
    expect(events).toEqual([{ type: 'start-failed', reason: 'not-found' }])
    expect(host.isRunning).toBe(false)
  })

  // A program that is there but is not verified is refused the same way as a missing one; only the
  // event and the log tell the two apart (`not-verified`), so that a half-updated folder can be
  // told from a system without the host. A folder is not a program file: that is `not-found`.
  it.each([
    ['without its SHA-256 manifest', () => fs.rmSync(`${program}.sha256`), 'not-verified'],
    [
      'whose bytes do not match the manifest',
      () => fs.writeFileSync(program, 'replaced program'),
      'not-verified'
    ],
    [
      'with a manifest that is not 64 hex digits',
      () => fs.writeFileSync(`${program}.sha256`, `${'g'.repeat(63)}\n`),
      'not-verified'
    ],
    [
      'with a manifest that is not text at all',
      () => fs.writeFileSync(`${program}.sha256`, Buffer.alloc(16, 0xff)),
      'not-verified'
    ],
    [
      'that is a folder',
      () => {
        fs.rmSync(program)
        fs.mkdirSync(program)
        writeManifest(program, '')
      },
      'not-found'
    ]
  ])('refuses a program %s without starting anything', async (_label, breakIt, reason) => {
    breakIt()
    const { host, spawnProcess, events } = harness()
    // The caller is told what it always was: nothing to run here, the old code does it.
    await expect(host.start()).rejects.toMatchObject({ reason: 'not-found' })
    expect(spawnProcess).not.toHaveBeenCalled()
    expect(events).toEqual([{ type: 'start-failed', reason }])
  })

  it('never looks in the start directory of a packaged app', () => {
    expect(rustHostProgramCandidates(true)).toHaveLength(1)
    expect(rustHostProgramCandidates(false)).toHaveLength(2)
  })

  it('counts a start without any hello as failed once the deadline passes, and kills it', async () => {
    const { host, spawned, events, clock } = harness({ mode: 'silent' })
    const started = host.start()
    // Past the wait the start is answered `starting`; only the deadline is a failure.
    const waiting = expect(started).rejects.toMatchObject({ reason: 'starting' })
    await spawned[0].spawned
    expect(clock.pending()).toEqual([RUST_HOST_HELLO_TIMEOUT_MS, RUST_HOST_START_WAIT_MS])
    const kill = vi.spyOn(spawned[0].child, 'kill')
    clock.fire(RUST_HOST_START_WAIT_MS)
    await waiting
    await delay(50)
    expect(kill).not.toHaveBeenCalled()
    expect(host.isStarting).toBe(true)
    expect(events).toEqual([])
    const deadline = expect(host.waitForHello()).rejects.toMatchObject({ reason: 'not-started' })
    expect(clock.pending()).toEqual([RUST_HOST_HELLO_TIMEOUT_MS])
    clock.fire(RUST_HOST_HELLO_TIMEOUT_MS)
    await deadline
    expect(kill).toHaveBeenCalledTimes(1)
    await expect(host.exited).resolves.toBeUndefined()
    await spawned[0].closed
    expect(hasExited(spawned[0].child)).toBe(true)
    expect(events).toEqual([{ type: 'start-failed', reason: 'not-started' }])
    expect(host.isRunning).toBe(false)
    expect(host.isStarting).toBe(false)
  })

  it('answers a late hello with `starting`, and is up for requests once the hello comes', async () => {
    const { host, spawned, events, clock } = harness({ mode: 'hello-late' })
    const started = host.start()
    const waiting = expect(started).rejects.toMatchObject({ reason: 'starting' })
    await spawned[0].spawned
    clock.fire(RUST_HOST_START_WAIT_MS)
    await waiting
    // Nothing was sent, so nothing can be called; the process was left alone.
    await expect(host.call('qapp.list', {})).rejects.toMatchObject({ reason: 'not-started' })
    expect(host.isStarting).toBe(true)
    await expect(host.waitForHello()).resolves.toBeUndefined()
    expect(host.isRunning).toBe(true)
    expect(events).toEqual([{ type: 'started', version: '0.0.0-fixture', methodCount: 3 }])
    expect(clock.pending()).toEqual([])
    await expect(host.call('qapp.list', {})).resolves.toEqual({ method: 'qapp.list', params: {} })
    await host.close()
  })

  it('is closed at once while it is still starting, after the wait was answered', async () => {
    const { host, spawned, events, clock } = harness({ mode: 'silent' })
    const started = host.start()
    const waiting = expect(started).rejects.toMatchObject({ reason: 'starting' })
    await spawned[0].spawned
    clock.fire(RUST_HOST_START_WAIT_MS)
    await waiting
    const kill = vi.spyOn(spawned[0].child, 'kill')
    await host.close()
    expect(kill).toHaveBeenCalledTimes(1)
    await spawned[0].closed
    expect(hasExited(spawned[0].child)).toBe(true)
    expect(clock.pending()).toEqual([])
    expect(events).toMatchObject([{ type: 'closed', pending: 0, stderrBytes: 0 }])
  })

  it('counts a process that ends by itself while still starting as a failed start', async () => {
    const { host, spawned, events, clock } = harness({ mode: 'exit-late' })
    const started = host.start()
    const waiting = expect(started).rejects.toMatchObject({ reason: 'starting' })
    await spawned[0].spawned
    clock.fire(RUST_HOST_START_WAIT_MS)
    await waiting
    // It ends on its own a moment later: the failure, told to whoever waits for the hello.
    const failure = expect(host.waitForHello()).rejects.toMatchObject({ reason: 'not-started' })
    await spawned[0].closed
    await failure
    expect(hasExited(spawned[0].child)).toBe(true)
    expect(events).toEqual([{ type: 'start-failed', reason: 'not-started' }])
    expect(host.isStarting).toBe(false)
    expect(clock.pending()).toEqual([])
  })

  it.each(['hello-wrong-protocol', 'hello-garbage', 'hello-not-object'])(
    'kills a %s process and counts the start as failed',
    async (mode) => {
      const { host, spawned, events } = harness({ mode })
      await expect(host.start()).rejects.toMatchObject({ reason: 'not-started' })
      await spawned[0].closed
      expect(hasExited(spawned[0].child)).toBe(true)
      expect(events).toEqual([{ type: 'start-failed', reason: 'not-started' }])
    }
  )

  it('counts a process that dies before the hello as a failed start', async () => {
    const { host, spawned, events } = harness({ mode: 'crash-before-hello' })
    await expect(host.start()).rejects.toMatchObject({ reason: 'not-started' })
    await spawned[0].closed
    expect(events).toEqual([{ type: 'start-failed', reason: 'not-started' }])
  })

  it('refuses to start twice, and to call before the hello', async () => {
    const { host } = harness()
    await expect(host.call('x.y', {})).rejects.toMatchObject({ reason: 'not-started' })
    const started = host.start()
    await expect(host.start()).rejects.toThrow('already started')
    await started
    await expect(host.call('qapp.list', {})).resolves.toEqual({
      method: 'qapp.list',
      params: {}
    })
    await host.close()
  })

  it('counts a running process that ends by itself as lost', async () => {
    const { host, spawned, events } = harness({ mode: 'exit-after-hello' })
    await host.start()
    await spawned[0].closed
    await expect(host.exited).resolves.toBeUndefined()
    expect(events).toEqual([
      { type: 'started', version: '0.0.0-fixture', methodCount: 3 },
      { type: 'lost', cause: 'exit', exitCode: 7, signal: null, pending: 0, stderrBytes: 0 }
    ])
    expect(host.isRunning).toBe(false)
  })
})

describe('requests', () => {
  it('hands every part over in order before the done value, with ids from one counter', async () => {
    const { host, spawned } = harness()
    await host.start()
    const parts: unknown[] = []
    await expect(
      host.call('qapp.list', { parts: 3, key: 'a' }, (value) => parts.push(value))
    ).resolves.toEqual({ method: 'qapp.list', params: { parts: 3, key: 'a' } })
    expect(parts).toEqual([{ index: 0 }, { index: 1 }, { index: 2 }])
    // Several requests at once are answered each under its own id.
    const answers = await Promise.all([
      host.call('a.one', { n: 1 }),
      host.call('a.two', { n: 2 }),
      host.call('b.one', { n: 3 })
    ])
    expect(answers).toEqual([
      { method: 'a.one', params: { n: 1 } },
      { method: 'a.two', params: { n: 2 } },
      { method: 'b.one', params: { n: 3 } }
    ])
    await host.close()
    expect(hasExited(spawned[0].child)).toBe(true)
  })

  it(
    'reassembles an answer of several megabytes that arrives in many pieces',
    { timeout: 30_000 },
    async () => {
      const { host } = harness({ mode: 'huge' })
      await host.start()
      const value = (await host.call('qapp.list', {})) as { text: string }
      expect(value.text).toBe('x'.repeat(3 * 1024 * 1024))
      await host.close()
    }
  )

  it('reassembles an answer whose frame comes in irregular pieces', async () => {
    const { host } = harness({ mode: 'chunked' })
    await host.start()
    await expect(host.call('x.y', { text: 'a'.repeat(4000) })).resolves.toEqual({
      method: 'x.y',
      params: { text: 'a'.repeat(4000) }
    })
    await host.close()
  })

  it.each([
    [
      'error-io',
      { kind: 'io', code: 'ENOENT', syscall: 'rename', path: 'C:\\old', dest: 'C:\\new' }
    ],
    ['error-message', { kind: 'message', message: 'fixture message' }],
    ['error-thrown', { kind: 'thrown', message: 'fixture thrown' }],
    ['error-unsupported', { kind: 'unsupported', message: 'fixture unsupported' }],
    ['error-bad-request', { kind: 'bad-request', message: 'fixture bad-request' }],
    ['error-too-large', { kind: 'too-large' }]
  ] as const)('answers an %s frame as RustHostMethodError', async (mode, detail) => {
    const { host, events } = harness({ mode })
    await host.start()
    const failure = await host.call('x.y', {}).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(RustHostMethodError)
    expect((failure as RustHostMethodError).detail).toEqual(detail)
    expect(events.at(-1)).toEqual({ type: 'answered' })
    // The process stays usable.
    await expect(host.call('x.z', {})).rejects.toBeInstanceOf(RustHostMethodError)
    await host.close()
  })

  it.each([
    [
      'a name, a code and a negative errno',
      { kind: 'thrown', message: 'boom', name: 'SafeZipError', code: 'EZ', errno: -3 },
      { kind: 'thrown', message: 'boom', name: 'SafeZipError', code: 'EZ', errno: -3 }
    ],
    [
      'a name only',
      { kind: 'thrown', message: 'boom', name: 'SafeZipError' },
      { kind: 'thrown', message: 'boom', name: 'SafeZipError' }
    ],
    [
      'an errno only',
      { kind: 'thrown', message: 'boom', errno: 0 },
      { kind: 'thrown', message: 'boom', errno: 0 }
    ]
  ] as const)('hands a thrown answer with %s over as it is', async (_label, error, detail) => {
    const { host, spawned, events } = harness({ mode: 'hang' })
    await host.start()
    const pending = host.call('x.y', {})
    spawned[0].child.stdout!.emit('data', encodeRustHostFrame({ t: 'error', id: 1, error }))
    const failure = await pending.catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(RustHostMethodError)
    expect((failure as RustHostMethodError).detail).toEqual(detail)
    expect(events.at(-1)).toEqual({ type: 'answered' })
  })

  it.each([
    ['no message', { kind: 'thrown' }],
    ['a message that is not a string', { kind: 'thrown', message: 3 }],
    ['a name that is not a string', { kind: 'thrown', message: 'x', name: 7 }],
    ['a null name', { kind: 'thrown', message: 'x', name: null }],
    ['a code that is not a string', { kind: 'thrown', message: 'x', code: 1 }],
    ['an errno that is not a number', { kind: 'thrown', message: 'x', errno: 'Z' }],
    ['a fractional errno', { kind: 'thrown', message: 'x', errno: 1.5 }],
    ['a null errno', { kind: 'thrown', message: 'x', errno: null }]
  ] as const)('takes a thrown answer with %s as a broken frame', async (_label, error) => {
    const { host, spawned, events } = harness({ mode: 'hang' })
    await host.start()
    const pending = host.call('x.y', {})
    spawned[0].child.stdout!.emit('data', encodeRustHostFrame({ t: 'error', id: 1, error }))
    await expect(pending).rejects.toBeInstanceOf(RustHostLostError)
    await spawned[0].closed
    expect(events.at(-1)).toMatchObject({ type: 'lost', cause: 'protocol', pending: 1 })
  })

  it('does not send a request over the frame limit', async () => {
    const { host, events } = harness()
    await host.start()
    const text = 'a'.repeat(RUST_HOST_FRAME_BYTES)
    await expect(host.call('x.y', { text })).rejects.toMatchObject({ reason: 'request-too-large' })
    // Nothing was sent: the next request is answered under the first request id.
    await expect(host.call('x.y', {})).resolves.toEqual({ method: 'x.y', params: {} })
    expect(events.filter((event) => event.type === 'answered')).toHaveLength(1)
    await host.close()
  }, 20_000)

  it('rejects the answer with the exception onPart threw, and keeps the process', async () => {
    const { host } = harness()
    await host.start()
    const failure = new Error('part handler broke')
    await expect(
      host.call('x.y', { parts: 3 }, (value) => {
        if ((value as { index: number }).index === 1) throw failure
      })
    ).rejects.toBe(failure)
    await expect(host.call('x.y', {})).resolves.toEqual({ method: 'x.y', params: {} })
    await host.close()
  })
})

describe('a process that ends or misbehaves', () => {
  const lostCases = [
    ['dies on the request', 'die-on-request', 3, null, 'exit'],
    ['dies after a part', 'die-after-part', 1, null, 'exit'],
    ['dies in the middle of a frame', 'die-half-frame', 1, null, 'exit'],
    ['answers with an id that was never sent', 'unknown-id', null, 'SIGTERM', 'protocol'],
    ['writes garbage', 'garbage', null, 'SIGTERM', 'protocol'],
    ['announces a frame over the limit', 'oversized', null, 'SIGTERM', 'protocol']
  ] as const
  it.each(lostCases)(
    '%s: every request is lost, told only after its close',
    async (_label, mode, exitCode, signal, cause) => {
      const order: string[] = []
      const { host, spawned, events } = harness({ mode })
      await host.start()
      const pending = host.call('x.y', { parts: 1 })
      void pending.then(
        () => order.push('resolved'),
        (error: unknown) => {
          order.push(error instanceof RustHostLostError ? 'lost' : `other:${String(error)}`)
        }
      )
      const child = spawned[0].child
      child.once('close', () => order.push('close'))
      await expect(pending).rejects.toBeInstanceOf(RustHostLostError)
      await spawned[0].closed
      // The 'close' listener of the test was registered first, so it ran before the process heard
      // the close: the loss is told after the close, never before.
      expect(order).toEqual(['close', 'lost'])
      // A process the bridge kills reports Node's signal for child.kill() on every platform.
      expect(events.at(-1)).toEqual({
        type: 'lost',
        cause,
        exitCode,
        signal,
        pending: 1,
        stderrBytes: 0
      })
      expect(host.isRunning).toBe(false)
    }
  )

  it('kills a process that answers done twice, keeping the answer that was complete', async () => {
    const { host, spawned, events } = harness({ mode: 'two-done' })
    await host.start()
    // The first done is a complete, valid answer; the second breaks the agreement.
    await expect(host.call('x.y', {})).resolves.toEqual({ method: 'x.y', params: {} })
    await waitUntil(() =>
      expect(events.at(-1)).toEqual({
        type: 'lost',
        cause: 'protocol',
        exitCode: null,
        signal: 'SIGTERM',
        pending: 0,
        stderrBytes: 0
      })
    )
    await spawned[0].closed
    expect(host.isRunning).toBe(false)
  })

  it('takes nothing for an answer that comes after a broken frame', async () => {
    const { host, spawned, events } = harness({ mode: 'hang' })
    await host.start()
    const answered = vi.fn()
    const pending = host.call('x.y', {})
    void pending.then(answered, () => undefined)
    // Both frames land in one chunk: the broken one first, then a complete answer.
    spawned[0].child.stdout!.emit(
      'data',
      Buffer.concat([
        encodeRustHostFrame({ t: 'nonsense' }),
        encodeRustHostFrame({ t: 'done', id: 1, value: 1 })
      ])
    )
    // Judged dead at once: not running any more, and nothing more is written to it.
    expect(host.isRunning).toBe(false)
    await expect(host.call('x.z', {})).rejects.toMatchObject({ reason: 'not-started' })
    await expect(pending).rejects.toBeInstanceOf(RustHostLostError)
    expect(answered).not.toHaveBeenCalled()
    await spawned[0].closed
    expect(events.at(-1)).toMatchObject({ type: 'lost', cause: 'protocol', pending: 1 })
  })

  it('survives an error of its output pipes, before and after the close', async () => {
    const { host, spawned } = harness()
    await host.start()
    // Without a listener such an error would be an uncaught exception of the main process.
    expect(() => spawned[0].child.stdout!.emit('error', new Error('read ECONNRESET'))).not.toThrow()
    expect(() => spawned[0].child.stderr!.emit('error', new Error('read ECONNRESET'))).not.toThrow()
    expect(host.isRunning).toBe(true)
    await expect(host.call('x.y', {})).resolves.toEqual({ method: 'x.y', params: {} })
    await host.close()
    expect(() => spawned[0].child.emit('error', new Error('write EPIPE'))).not.toThrow()
    expect(() => spawned[0].child.stdout!.emit('error', new Error('read ECONNRESET'))).not.toThrow()
  })

  it('counts a loss with several requests waiting once, with the number that were waiting', async () => {
    const { host, events } = harness({ mode: 'die-on-request' })
    await host.start()
    const pending = Promise.allSettled([
      host.call('x.y', {}),
      host.call('x.z', {}),
      host.call('x.w', {})
    ])
    // The fixture dies on the first request; the other two are sent after it and are lost too.
    const results = await pending
    expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected', 'rejected'])
    expect(events.filter((event) => event.type === 'lost')).toEqual([
      { type: 'lost', cause: 'exit', exitCode: 3, signal: null, pending: 3, stderrBytes: 0 }
    ])
  })

  it('kills a process whose pong does not answer a ping that was sent, once nothing is waiting', async () => {
    const { host, spawned, events, clock } = harness({ mode: 'wrong-pong' })
    await host.start()
    await expect(host.call('x.y', {})).resolves.toEqual({ method: 'x.y', params: {} })
    // The ping is sent by the timer only while a request waits.
    expect(clock.pending()).toEqual([])
    const second = host.call('x.z', {})
    clock.fire(RUST_HOST_PING_INTERVAL_MS)
    await expect(second).resolves.toEqual({ method: 'x.z', params: {} })
    await waitUntil(() =>
      expect(events.at(-1)).toMatchObject({ type: 'lost', cause: 'protocol', pending: 0 })
    )
    await spawned[0].closed
    expect(host.isRunning).toBe(false)
  })
})

describe('liveness of a slow process', () => {
  it('waits with timers that keep nothing alive, and takes the last turn without being woken', () => {
    const timer = defaultTimers.setTimeout(() => {}, 60_000) as NodeJS.Timeout
    const turn = defaultTimers.setImmediate(() => {}) as NodeJS.Immediate
    try {
      expect(timer.hasRef()).toBe(false)
      // An idle event loop sleeps on over an unref'd immediate until something else happens.
      expect(turn.hasRef()).toBe(true)
    } finally {
      clearTimeout(timer)
      clearImmediate(turn)
    }
  })

  const TICKS = RUST_HOST_SILENCE_LIMIT_MS / RUST_HOST_PING_INTERVAL_MS
  /** What the process wrote to the fixture, frame by frame. */
  function writtenFrames(child: ChildProcess): () => Buffer[] {
    const writes = vi.spyOn(child.stdin!, 'write')
    return () => writes.mock.calls.map(([chunk]) => chunk as Buffer)
  }
  const pingsOf = (frames: Buffer[]) => frames.filter((frame) => frame.includes('"ping"')).length

  it('is pinged every 10 s while a request waits, and any frame from it starts the count over', async () => {
    const { host, spawned, clock, events } = harness({ mode: 'slow-answer' })
    await host.start()
    const kill = vi.spyOn(spawned[0].child, 'kill')
    const written = writtenFrames(spawned[0].child)
    let pongs = 0
    spawned[0].child.stdout?.on('data', (chunk: Buffer) => {
      if (String(chunk).includes('"pong"')) pongs += 1
    })
    const pending = host.call('x.y', {})
    // One clock only, the 10 s tick; a request never moves it.
    expect(clock.pending()).toEqual([RUST_HOST_PING_INTERVAL_MS])
    expect(pingsOf(written())).toBe(0)
    // Longer than the silence limit, with the pong of every ping landing before the next tick.
    for (let tick = 1; tick <= TICKS + 1; tick += 1) {
      clock.fire(RUST_HOST_PING_INTERVAL_MS)
      expect(pingsOf(written())).toBe(tick)
      // The fixture answers the ping although its service is busy with the request.
      await waitUntil(() => expect(pongs).toBe(tick))
      expect(clock.pending()).toEqual([RUST_HOST_PING_INTERVAL_MS])
    }
    await clock.runImmediates()
    expect(kill).not.toHaveBeenCalled()
    expect(host.isRunning).toBe(true)
    // A request has no deadline: the slow answer is taken whenever it comes.
    await expect(pending).resolves.toEqual({ method: 'x.y' })
    expect(clock.pending()).toEqual([])
    expect(events.filter((event) => event.type === 'lost')).toEqual([])
    await host.close()
  })

  it('is killed after 30 s without any frame while a request waits, and the request is lost', async () => {
    const { host, spawned, clock, events } = harness({ mode: 'hang' })
    await host.start()
    const kill = vi.spyOn(spawned[0].child, 'kill')
    const written = writtenFrames(spawned[0].child)
    const pending = host.call('x.y', {})
    const rejected = expect(pending).rejects.toBeInstanceOf(RustHostLostError)
    for (let tick = 1; tick < TICKS; tick += 1) {
      clock.fire(RUST_HOST_PING_INTERVAL_MS)
      // Every tick pings; the first silent ticks only count.
      expect(pingsOf(written())).toBe(tick)
      expect(kill).not.toHaveBeenCalled()
    }
    clock.fire(RUST_HOST_PING_INTERVAL_MS)
    expect(kill).not.toHaveBeenCalled()
    // The count is at its end, but what arrived meanwhile gets one more turn of the event loop.
    await clock.runImmediates()
    expect(kill).toHaveBeenCalledTimes(1)
    await rejected
    await spawned[0].closed
    expect(events.at(-1)).toMatchObject({ type: 'lost', cause: 'unresponsive', pending: 1 })
    expect(host.isRunning).toBe(false)
  })

  it('is not kept alive by requests that keep coming while it hangs', async () => {
    const { host, spawned, clock } = harness({ mode: 'hang' })
    await host.start()
    const kill = vi.spyOn(spawned[0].child, 'kill')
    const lost = Array.from({ length: 6 }, () =>
      expect(host.call('x.y', {})).rejects.toBeInstanceOf(RustHostLostError)
    )
    for (let tick = 1; tick <= TICKS; tick += 1) {
      // Two new requests between any two ticks: none of them moves the clock or the count.
      clock.fire(RUST_HOST_PING_INTERVAL_MS)
      void host.call('x.y', {}).catch(() => undefined)
      void host.call('x.y', {}).catch(() => undefined)
    }
    await clock.runImmediates()
    expect(kill).toHaveBeenCalledTimes(1)
    for (const rejection of lost) await rejection
    // Nothing is left to fire.
    expect(clock.pending()).toEqual([])
  })

  it('spares a process when a frame lands in the turn after the count reached its end', async () => {
    const { host, spawned, clock } = harness({ mode: 'hang' })
    await host.start()
    const kill = vi.spyOn(spawned[0].child, 'kill')
    const written = writtenFrames(spawned[0].child)
    const lastPingId = () => {
      const last = written()
        .filter((frame) => frame.includes('"ping"'))
        .at(-1)!
      return (JSON.parse(String(last.subarray(4))) as { id: number }).id
    }
    const pending = host.call('x.y', {})
    for (let tick = 0; tick < TICKS; tick += 1) clock.fire(RUST_HOST_PING_INTERVAL_MS)
    // The count is at its end; the pong of the last ping lands now, before the turn is over.
    spawned[0].child.stdout!.emit('data', encodeRustHostFrame({ t: 'pong', id: lastPingId() }))
    await clock.runImmediates()
    expect(kill).not.toHaveBeenCalled()
    expect(host.isRunning).toBe(true)
    // The count started over: it takes three more silent ticks to reach its end again.
    for (let tick = 1; tick < TICKS; tick += 1) clock.fire(RUST_HOST_PING_INTERVAL_MS)
    await clock.runImmediates()
    expect(kill).not.toHaveBeenCalled()
    clock.fire(RUST_HOST_PING_INTERVAL_MS)
    await clock.runImmediates()
    expect(kill).toHaveBeenCalledTimes(1)
    await expect(pending).rejects.toBeInstanceOf(RustHostLostError)
  })

  /**
   * A process whose clock the test moves by hand: the ticks fire only when the test fires them,
   * and the wall clock is whatever the test says, so an hour can pass between two ticks as it does
   * when the computer sleeps.
   */
  function sleepingComputer(mode: string) {
    const clock = manualTimers()
    const wall = { now: 1_700_000_000_000 }
    const fixture = spawnFixture(() => mode)
    const events: RustHostProcessEvent[] = []
    const host = new RustHostProcess({
      candidates: () => [program],
      spawn: fixture.spawnProcess,
      timers: { ...clock.timers, now: () => wall.now },
      report: (event) => {
        events.push(event)
      }
    })
    return { ...fixture, clock, wall, events, host }
  }

  it('counts ticks, not the clock: an hour that passed in one tick while a request waits is no silence', async () => {
    const { host, spawned, clock, wall, events } = sleepingComputer('slow-answer')
    await host.start()
    const kill = vi.spyOn(spawned[0].child, 'kill')
    const pending = host.call('x.y', {})
    // The computer sleeps an hour between two ticks: the clock moves, the ticks do not.
    wall.now += 60 * 60 * 1000
    clock.fire(RUST_HOST_PING_INTERVAL_MS)
    await clock.runImmediates()
    expect(kill).not.toHaveBeenCalled()
    expect(host.isRunning).toBe(true)
    expect(events.filter((event) => event.type === 'lost')).toEqual([])
    // Awake again: the program answers what it was asked, and the answer is taken.
    await expect(pending).resolves.toEqual({ method: 'x.y' })
    expect(kill).not.toHaveBeenCalled()
    expect(events.filter((event) => event.type === 'lost')).toEqual([])
    await host.close()
  })

  it('after the computer woke, a program that answers nothing any more is still killed after three ticks', async () => {
    const { host, spawned, clock, wall, events } = sleepingComputer('hang')
    await host.start()
    const kill = vi.spyOn(spawned[0].child, 'kill')
    const rejected = expect(host.call('x.y', {})).rejects.toBeInstanceOf(RustHostLostError)
    wall.now += 60 * 60 * 1000
    for (let tick = 1; tick < TICKS; tick += 1) {
      clock.fire(RUST_HOST_PING_INTERVAL_MS)
      expect(kill).not.toHaveBeenCalled()
    }
    clock.fire(RUST_HOST_PING_INTERVAL_MS)
    await clock.runImmediates()
    expect(kill).toHaveBeenCalledTimes(1)
    await rejected
    await spawned[0].closed
    expect(events.filter((event) => event.type === 'lost')).toEqual([
      expect.objectContaining({ cause: 'unresponsive', pending: 1 })
    ])
    expect(host.isRunning).toBe(false)
  })
})

describe('closing', () => {
  it('ends stdin, lets the process finish and exit 0, and resolves after its real close', async () => {
    const { host, spawned, events, clock } = harness({ mode: 'slow-exit' })
    await host.start()
    let closed = false
    spawned[0].child.once('close', () => {
      closed = true
    })
    const closing = host.close()
    let settled = false
    void closing.then(() => {
      settled = true
    })
    await delay(100)
    expect(settled).toBe(false)
    await expect(closing).resolves.toBeUndefined()
    expect(closed).toBe(true)
    expect(spawned[0].child.exitCode).toBe(0)
    expect(events.at(-1)).toMatchObject({ type: 'closed', exitCode: 0, pending: 0 })
    expect(clock.pending()).toEqual([])
  })

  it('kills a process that does not leave within the grace period, losing what it still held', async () => {
    const { host, spawned, events, clock } = harness({ mode: 'hang' })
    await host.start()
    const kill = vi.spyOn(spawned[0].child, 'kill')
    // `hang` answers nothing and ignores the end of stdin: only the grace period ends it.
    const pending = host.call('x.y', {})
    const closing = host.close(RUST_HOST_CLOSE_GRACE_MS)
    let settled = false
    void closing.then(() => {
      settled = true
    })
    await delay(100)
    expect(settled).toBe(false)
    expect(kill).not.toHaveBeenCalled()
    clock.fire(RUST_HOST_CLOSE_GRACE_MS)
    await expect(closing).resolves.toBeUndefined()
    await expect(pending).rejects.toBeInstanceOf(RustHostLostError)
    await spawned[0].closed
    expect(hasExited(spawned[0].child)).toBe(true)
    expect(events.at(-1)).toMatchObject({ type: 'closed', pending: 1 })
    // Closing again is nothing.
    await expect(host.close()).resolves.toBeUndefined()
    await expect(host.call('x.y', {})).rejects.toMatchObject({ reason: 'not-started' })
  })

  it('refuses new requests and answers the ones in flight while closing', async () => {
    const { host } = harness()
    await host.start()
    const pending = host.call('x.y', {})
    const closing = host.close()
    await expect(host.call('x.z', {})).rejects.toMatchObject({ reason: 'closing' })
    await expect(pending).resolves.toEqual({ method: 'x.y', params: {} })
    await closing
  })

  it('ends a process that has not said hello yet', async () => {
    const { host, spawned } = harness({ mode: 'silent' })
    const started = host.start()
    const closing = host.close()
    await expect(started).rejects.toMatchObject({ reason: 'not-started' })
    await expect(closing).resolves.toBeUndefined()
    await spawned[0].closed
    expect(hasExited(spawned[0].child)).toBe(true)
  })

  it('is nothing for a process that was never started', async () => {
    const { host, spawnProcess } = harness()
    await expect(host.close()).resolves.toBeUndefined()
    await expect(host.exited).resolves.toBeUndefined()
    expect(spawnProcess).not.toHaveBeenCalled()
  })

  it('counts the bytes the process wrote to stderr without keeping them', async () => {
    const { host, events } = harness({ mode: 'stderr' })
    await host.start()
    await host.close()
    const message = 'synthetic panic message that must stay out of the log'
    expect(events.at(-1)).toMatchObject({ type: 'closed', stderrBytes: message.length })
    expect(JSON.stringify(events)).not.toContain(message)
  })
})
