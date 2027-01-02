import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { manualTimers } from './__fixtures__/rustHostTestClock'
import {
  RUST_HOST_PROGRAM_NAME,
  type RustHostChild,
  type RustHostSpawn,
  type RustHostSpawnOptions
} from './hostProcess'
import {
  RUST_HOST_FAILURES_BEFORE_DISABLED,
  closeRustHost,
  getRustHostClient,
  resetRustHostForTest,
  setRustHostOptionsForTest
} from './rustHost'
import { RustHostLostError, RustHostUnavailableError } from './types'

// Real child processes: a busy machine (or a loaded CI runner) must not time these out at the default.
vi.setConfig({ testTimeout: 30_000 })

// The program is verified against real files, so this file reads the real file system.
vi.unmock('fs')
vi.unmock('node:fs')

const fixturePath = path.resolve(
  process.cwd(),
  'packages/app/src/main/rustHost/__fixtures__/rustHostFixture.mjs'
)
const programBytes = 'synthetic host program'
const stderrMessage = 'synthetic panic message that must stay out of the log'
let programRoot: string
let program: string
let liveChildren: ChildProcess[] = []

/** The fixture as the shared instance would spawn it; the mode is chosen per start. */
const spawnFixture = (mode: (start: number) => string) => {
  const spawned: { child: ChildProcess; mode: string; closed: Promise<void> }[] = []
  const spawnProcess = vi.fn<RustHostSpawn>((_program, _args, options: RustHostSpawnOptions) => {
    const modeNow = mode(spawned.length)
    const child = spawn(process.execPath, [fixturePath, modeNow], options)
    liveChildren.push(child)
    spawned.push({
      child,
      mode: modeNow,
      closed: new Promise((resolve) => void child.once('close', () => resolve()))
    })
    return child as unknown as RustHostChild
  })
  return { spawned, spawnProcess }
}

const hasExited = (child: ChildProcess): boolean =>
  child.exitCode !== null || child.signalCode !== null

/** Wires the shared instance to the fixture, with the clock in the test's hand. */
function arrange(
  mode: string | ((start: number) => string),
  platform: NodeJS.Platform = 'win32',
  extra: { waitForStart?: boolean } = {}
) {
  const clock = manualTimers()
  const fixture = spawnFixture(typeof mode === 'function' ? mode : () => mode)
  const candidates = vi.fn(() => [program])
  setRustHostOptionsForTest({
    spawn: fixture.spawnProcess,
    candidates,
    platform,
    timers: clock.timers,
    ...extra
  })
  return { ...fixture, clock, candidates }
}

const logs: string[] = []
const warn = vi.spyOn(console, 'warn').mockImplementation((line: string) => {
  logs.push(String(line))
})
vi.spyOn(console, 'info').mockImplementation((line: string) => {
  logs.push(String(line))
})

beforeEach(() => {
  liveChildren = []
  logs.length = 0
  programRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'magicpot-rust-host-shared-'))
  program = path.join(programRoot, RUST_HOST_PROGRAM_NAME)
  fs.writeFileSync(program, programBytes)
  fs.writeFileSync(
    `${program}.sha256`,
    `${createHash('sha256').update(programBytes).digest('hex')}\n`
  )
})
afterEach(async () => {
  await resetRustHostForTest()
  for (const child of liveChildren.splice(0)) {
    if (hasExited(child)) continue
    const closed = new Promise<void>((resolve) => void child.once('close', () => resolve()))
    child.kill()
    await closed
  }
  fs.rmSync(programRoot, { recursive: true, force: true })
})

// A loaded machine starts the fixture program slowly: the hello may take seconds.
const waitUntil = (check: () => void) => vi.waitFor(check, { timeout: 10_000 })

const unavailable = (reason: RustHostUnavailableError['reason']) => ({
  name: 'RustHostUnavailableError',
  reason
})

describe('the shared Rust host client', () => {
  it('is one object, and starts one process for every caller', async () => {
    expect(getRustHostClient()).toBe(getRustHostClient())
    const { spawnProcess, spawned } = arrange('ok')
    const answers = await Promise.all([
      getRustHostClient().call('qapp.list', {}),
      getRustHostClient().call('customSkill.list', {}),
      getRustHostClient().call('targetScheme.list', {})
    ])
    expect(answers).toEqual([
      { method: 'qapp.list', params: {} },
      { method: 'customSkill.list', params: {} },
      { method: 'targetScheme.list', params: {} }
    ])
    expect(spawnProcess).toHaveBeenCalledTimes(1)
    await expect(getRustHostClient().call('qapp.get', { key: 'a' })).resolves.toEqual({
      method: 'qapp.get',
      params: { key: 'a' }
    })
    expect(spawnProcess).toHaveBeenCalledTimes(1)
    await closeRustHost()
    expect(hasExited(spawned[0].child)).toBe(true)
  })

  it('starts nothing before the first call', async () => {
    const { spawnProcess } = arrange('ok')
    expect(spawnProcess).not.toHaveBeenCalled()
    await getRustHostClient().call('qapp.list', {})
    expect(spawnProcess).toHaveBeenCalledTimes(1)
  })

  it('answers RustHostUnavailableError when no program can be found, counting one fault', async () => {
    const { spawnProcess } = arrange('ok')
    fs.rmSync(program)
    await expect(getRustHostClient().call('qapp.list', {})).rejects.toMatchObject(
      unavailable('not-found')
    )
    expect(spawnProcess).not.toHaveBeenCalled()
    expect(logs).toEqual(['[RustHost] start failed reason=not-found consecutive=1'])
  })

  it('tells a program that is there but not verified by the log only: still not-found, one fault', async () => {
    const { spawnProcess } = arrange('ok')
    // A folder half changed by an update or an uninstall: the program is there, its manifest is not.
    fs.rmSync(`${program}.sha256`)
    await expect(getRustHostClient().call('qapp.list', {})).rejects.toMatchObject(
      unavailable('not-found')
    )
    expect(spawnProcess).not.toHaveBeenCalled()
    expect(logs).toEqual(['[RustHost] start failed reason=not-verified consecutive=1'])
  })

  it('starts a fresh process after one was lost, and the fault count starts over at an answer', async () => {
    const { spawned, spawnProcess } = arrange((start) => (start === 0 ? 'die-on-request' : 'ok'))
    await expect(getRustHostClient().call('qapp.list', {})).rejects.toBeInstanceOf(
      RustHostLostError
    )
    await spawned[0].closed
    await expect(getRustHostClient().call('qapp.list', {})).resolves.toEqual({
      method: 'qapp.list',
      params: {}
    })
    expect(spawnProcess).toHaveBeenCalledTimes(2)
    expect(logs).toEqual([
      '[RustHost] started version=0.0.0-fixture methods=3',
      '[RustHost] lost cause=exit exitCode=3 signal=null pending=1 stderrBytes=0 consecutive=1',
      '[RustHost] started version=0.0.0-fixture methods=3'
    ])
  })

  it('never writes to a process judged dead, and the next request waits for a fresh one', async () => {
    const { spawned, spawnProcess } = arrange((start) => (start === 0 ? 'garbage' : 'ok'))
    const first = getRustHostClient().call('qapp.list', {})
    const lost = expect(first).rejects.toBeInstanceOf(RustHostLostError)
    // 'garbage' breaks the protocol on its first request; the loss is told after its close.
    await waitUntil(() => expect(spawnProcess).toHaveBeenCalledTimes(1))
    const writes = vi.spyOn(spawned[0].child.stdin!, 'write')
    await lost
    const writtenWhenLost = writes.mock.calls.length
    await spawned[0].closed
    await expect(getRustHostClient().call('qapp.list', {})).resolves.toEqual({
      method: 'qapp.list',
      params: {}
    })
    expect(spawnProcess).toHaveBeenCalledTimes(2)
    // Nothing more was written to the process judged dead.
    expect(writes.mock.calls).toHaveLength(writtenWhenLost)
    expect(logs.filter((line) => line.includes('lost cause='))).toEqual([
      '[RustHost] lost cause=protocol exitCode=null signal=SIGTERM pending=1 stderrBytes=0 consecutive=1'
    ])
  })

  it('counts faults per process, not per request', async () => {
    const { spawned } = arrange((start) => (start === 0 ? 'die-on-request' : 'ok'))
    const results = await Promise.allSettled([
      getRustHostClient().call('a', {}),
      getRustHostClient().call('b', {}),
      getRustHostClient().call('c', {}),
      getRustHostClient().call('d', {}),
      getRustHostClient().call('e', {})
    ])
    expect(results.every((result) => result.status === 'rejected')).toBe(true)
    await spawned[0].closed
    expect(logs.filter((line) => line.includes('lost cause=exit'))).toEqual([
      '[RustHost] lost cause=exit exitCode=3 signal=null pending=5 stderrBytes=0 consecutive=1'
    ])
    await expect(getRustHostClient().call('f', {})).resolves.toEqual({ method: 'f', params: {} })
    expect(logs.at(-1)).toBe('[RustHost] started version=0.0.0-fixture methods=3')
  })

  it('gives up on the host after three faults in a row, for the rest of the run', async () => {
    const { spawned, spawnProcess, candidates, clock } = arrange('silent')
    const failures: unknown[] = []
    for (let attempt = 0; attempt < RUST_HOST_FAILURES_BEFORE_DISABLED; attempt += 1) {
      const pending = getRustHostClient()
        .call('qapp.list', {})
        .catch((error: unknown) => error)
      // Each attempt starts its own process, which says nothing: past the wait the request is
      // answered `starting`, and the hello deadline ends the process, which is the fault.
      await waitUntil(() => expect(spawnProcess).toHaveBeenCalledTimes(attempt + 1))
      await waitUntil(() => expect(clock.pending()).toEqual([30_000, 2_000]))
      clock.fire(2_000)
      failures.push(await pending)
      clock.fire(30_000)
      await spawned[attempt].closed
    }
    expect(failures).toHaveLength(RUST_HOST_FAILURES_BEFORE_DISABLED)
    // The requests themselves were answered `starting`, which is not a fault; the three silent
    // processes are.
    for (const failure of failures) expect(failure).toMatchObject(unavailable('starting'))
    expect(logs).toEqual([
      '[RustHost] start failed reason=not-started consecutive=1',
      '[RustHost] start failed reason=not-started consecutive=2',
      '[RustHost] start failed reason=not-started consecutive=3 disabled=true'
    ])
    candidates.mockClear()
    spawnProcess.mockClear()
    await expect(getRustHostClient().call('qapp.list', {})).rejects.toMatchObject(
      unavailable('disabled')
    )
    expect(candidates).not.toHaveBeenCalled()
    expect(spawnProcess).not.toHaveBeenCalled()
    expect(logs).toHaveLength(3)
  })

  it('counts an answer as a break in the row of faults', async () => {
    // The first process dies at once; each later one answers one request and dies on the next.
    const { spawned } = arrange((start) =>
      start === 0 ? 'die-on-request' : 'die-on-second-request'
    )
    for (let round = 0; round < RUST_HOST_FAILURES_BEFORE_DISABLED; round += 1) {
      await expect(getRustHostClient().call('qapp.list', {})).rejects.toBeInstanceOf(
        RustHostLostError
      )
      await spawned.at(-1)!.closed
      await expect(getRustHostClient().call('qapp.list', {})).resolves.toEqual({
        method: 'qapp.list',
        params: {}
      })
    }
    expect(logs.filter((line) => line.includes('consecutive='))).toEqual([
      '[RustHost] lost cause=exit exitCode=3 signal=null pending=1 stderrBytes=0 consecutive=1',
      '[RustHost] lost cause=exit exitCode=3 signal=null pending=1 stderrBytes=0 consecutive=1',
      '[RustHost] lost cause=exit exitCode=3 signal=null pending=1 stderrBytes=0 consecutive=1'
    ])
    // Still enabled after three rounds of loss and answer: the seventh call loses the last
    // process (its second request) and counts 1 again, the eighth works.
    expect(logs.filter((line) => line.includes('disabled'))).toEqual([])
    await expect(getRustHostClient().call('qapp.list', {})).rejects.toBeInstanceOf(
      RustHostLostError
    )
    await spawned.at(-1)!.closed
    expect(logs.filter((line) => line.includes('consecutive='))).toHaveLength(4)
    await expect(getRustHostClient().call('qapp.list', {})).resolves.toEqual({
      method: 'qapp.list',
      params: {}
    })
  })

  it('looks for nothing on a system that is not Windows, and counts no fault', async () => {
    const { spawnProcess, candidates } = arrange('ok', 'linux')
    await expect(getRustHostClient().call('qapp.list', {})).rejects.toMatchObject(
      unavailable('not-found')
    )
    await expect(getRustHostClient().call('qapp.list', {})).rejects.toMatchObject(
      unavailable('not-found')
    )
    expect(candidates).not.toHaveBeenCalled()
    expect(spawnProcess).not.toHaveBeenCalled()
    expect(logs).toEqual([])
  })

  it('logs no path, no method and no content', async () => {
    const { spawned } = arrange((start) => (start === 0 ? 'die-after-part' : 'stderr'))
    await expect(
      getRustHostClient().call(
        'secret.method/with name',
        { path: 'C:\\private\\file.txt' },
        () => {}
      )
    ).rejects.toBeInstanceOf(RustHostLostError)
    await spawned[0].closed
    await getRustHostClient().call('another.secret', { secret: 'value' })
    await closeRustHost()
    expect(logs.length).toBeGreaterThan(0)
    const text = logs.join('\n')
    expect(text).not.toContain(programRoot)
    expect(text).not.toContain('secret')
    expect(text).not.toContain('private')
    expect(text).not.toContain('synthetic panic')
    expect(text).not.toContain('another.')
    expect(logs.at(-1)).toBe(
      `[RustHost] closed exitCode=0 signal=null pending=0 stderrBytes=${stderrMessage.length}`
    )
  })

  it('closes the process at the end and refuses every later call without starting anything', async () => {
    const { spawned, spawnProcess } = arrange('ok')
    await getRustHostClient().call('qapp.list', {})
    await closeRustHost()
    expect(hasExited(spawned[0].child)).toBe(true)
    expect(spawned[0].child.exitCode).toBe(0)
    await expect(getRustHostClient().call('qapp.list', {})).rejects.toMatchObject(
      unavailable('closing')
    )
    expect(spawnProcess).toHaveBeenCalledTimes(1)
    expect(logs.at(-1)).toBe('[RustHost] closed exitCode=0 signal=null pending=0 stderrBytes=0')
  })

  it('answers `starting` past the wait, counts no fault, and serves the next request once the hello came', async () => {
    const { spawned, spawnProcess, clock } = arrange('hello-late')
    const pending = getRustHostClient().call('qapp.list', {})
    await waitUntil(() => expect(spawnProcess).toHaveBeenCalledTimes(1))
    await waitUntil(() => expect(clock.pending()).toEqual([30_000, 2_000]))
    clock.fire(2_000)
    await expect(pending).rejects.toMatchObject(unavailable('starting'))
    // Still starting, nothing killed, no fault counted.
    expect(hasExited(spawned[0].child)).toBe(false)
    expect(logs.filter((line) => line.includes('consecutive='))).toEqual([])
    // A request that comes now is answered at once: the wait is counted once, from the spawn.
    await expect(getRustHostClient().call('qapp.list', {})).rejects.toMatchObject(
      unavailable('starting')
    )
    expect(spawnProcess).toHaveBeenCalledTimes(1)
    // The hello comes: the same process serves from then on.
    await waitUntil(() =>
      expect(logs).toContain('[RustHost] started version=0.0.0-fixture methods=3')
    )
    await expect(getRustHostClient().call('qapp.list', {})).resolves.toEqual({
      method: 'qapp.list',
      params: {}
    })
    expect(spawnProcess).toHaveBeenCalledTimes(1)
    expect(logs.filter((line) => line.includes('consecutive='))).toEqual([])
  })

  it('waits for the hello of a slow process when a test asks to, and answers from the host', async () => {
    const { spawned, spawnProcess, clock } = arrange('hello-late', 'win32', { waitForStart: true })
    const pending = getRustHostClient().call('qapp.list', {})
    await waitUntil(() => expect(spawnProcess).toHaveBeenCalledTimes(1))
    await waitUntil(() => expect(clock.pending()).toEqual([30_000, 2_000]))
    clock.fire(2_000)
    // Nothing is answered `starting`: the request waits for the hello and gets the host's answer.
    await waitUntil(() =>
      expect(logs).toContain('[RustHost] started version=0.0.0-fixture methods=3')
    )
    await expect(pending).resolves.toEqual({ method: 'qapp.list', params: {} })
    expect(hasExited(spawned[0].child)).toBe(false)
    expect(spawnProcess).toHaveBeenCalledTimes(1)
  })

  it('closing while a process is still starting kills it at once, without waiting for its hello', async () => {
    const { spawned, spawnProcess, clock } = arrange('hello-late')
    const pending = getRustHostClient().call('qapp.list', {})
    await waitUntil(() => expect(spawnProcess).toHaveBeenCalledTimes(1))
    const closing = closeRustHost()
    await expect(pending).rejects.toMatchObject(unavailable('closing'))
    // Resolved long before the hello deadline, which never fired.
    await closing
    expect(clock.pending()).toEqual([])
    expect(spawnProcess).toHaveBeenCalledTimes(1)
    expect(hasExited(spawned[0].child)).toBe(true)
    // The application's own doing: not a fault of the host.
    expect(logs.filter((line) => line.includes('consecutive='))).toEqual([])
    await expect(getRustHostClient().call('qapp.list', {})).rejects.toMatchObject(
      unavailable('closing')
    )
  })

  it('closing ends a process that ignores the end of stdin after the grace period', async () => {
    const { spawned, clock } = arrange('hang')
    const pending = getRustHostClient().call('qapp.list', {})
    const rejected = expect(pending).rejects.toBeInstanceOf(RustHostLostError)
    await waitUntil(() =>
      expect(logs).toContain('[RustHost] started version=0.0.0-fixture methods=3')
    )
    const closing = closeRustHost()
    await waitUntil(() => expect(clock.pending()).toEqual([7_000]))
    clock.fire(7_000)
    await closing
    await rejected
    expect(hasExited(spawned[0].child)).toBe(true)
  })

  it('is nothing to close when nothing was ever started, and nothing starts afterwards', async () => {
    const { spawnProcess } = arrange('ok')
    await expect(closeRustHost()).resolves.toBeUndefined()
    expect(spawnProcess).not.toHaveBeenCalled()
    await expect(getRustHostClient().call('qapp.list', {})).rejects.toMatchObject(
      unavailable('closing')
    )
    expect(spawnProcess).not.toHaveBeenCalled()
  })
})
