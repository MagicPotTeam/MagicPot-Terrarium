import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { manualTimers } from './__fixtures__/rustHostTestClock'
import { callRustHost } from './errors'
import {
  RUST_HOST_PROTOCOL,
  RustHostLostError,
  RustHostMethodError,
  RustHostUnavailableError,
  type RustHostClient,
  type RustHostEngine,
  type RustHostServiceCall,
  type RustHostServiceName
} from './types'
import {
  RUST_HOST_ENGINE_ENV,
  compareRustHostShadowResults,
  resolveRustHostEngine,
  runRustHostService
} from './engine'
import {
  RUST_HOST_PROGRAM_NAME,
  type RustHostChild,
  type RustHostSpawn,
  type RustHostSpawnOptions
} from './hostProcess'
import { resetRustHostForTest, setRustHostOptionsForTest } from './rustHost'

// Real child processes: a busy machine (or a loaded CI runner) must not time these out at the default.
vi.setConfig({ testTimeout: 30_000 })

const state = vi.hoisted(() => ({ config: {} as Record<string, unknown> }))
vi.mock('../config/config', () => ({ getConfig: () => state.config }))
// The shared client checks the program against real files at the end of this file.
vi.unmock('node:fs')

const fixturePath = path.resolve(
  process.cwd(),
  'packages/app/src/main/rustHost/__fixtures__/rustHostFixture.mjs'
)
const logs: string[] = []
vi.spyOn(console, 'info').mockImplementation((line: string) => {
  logs.push(String(line))
})
vi.spyOn(console, 'warn').mockImplementation((line: string) => {
  logs.push(String(line))
})

const services: RustHostServiceName[] = ['target_scheme', 'custom_skill', 'qapp']
const windows: NodeJS.Platform = 'win32'

// The bridge asks the host only on Windows. Everything in this file is TypeScript and runs on any
// system, so the file says it runs there; the tests about other systems name their platform.
const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
beforeAll(() => {
  Object.defineProperty(process, 'platform', { ...realPlatform, value: 'win32' })
})
afterAll(() => {
  Object.defineProperty(process, 'platform', realPlatform)
})

describe('resolveRustHostEngine', () => {
  beforeAll(async () => {
    // The configuration is loaded on first use; the mock of it is what gets loaded here.
    resolveRustHostEngine('qapp', {}, false, windows)
    await vi.dynamicImportSettled()
  })

  beforeEach(() => {
    state.config = {}
    delete process.env[RUST_HOST_ENGINE_ENV]
  })

  it.each(services)('is ts for %s when nothing is configured', (service) => {
    expect(resolveRustHostEngine(service, {}, false, windows)).toBe('ts')
    state.config = { rust_host_config: { target_scheme: 'rust' } }
    expect(resolveRustHostEngine(service, {}, false, windows)).toBe(
      service === 'target_scheme' ? 'rust' : 'ts'
    )
  })

  it('reads the field of its own service, every time', () => {
    state.config = {
      rust_host_config: { target_scheme: 'shadow', custom_skill: 'rust', qapp: 'ts' }
    }
    expect(resolveRustHostEngine('target_scheme', {}, false, windows)).toBe('shadow')
    expect(resolveRustHostEngine('custom_skill', {}, false, windows)).toBe('rust')
    expect(resolveRustHostEngine('qapp', {}, false, windows)).toBe('ts')
    state.config = { rust_host_config: { target_scheme: 'ts' } }
    expect(resolveRustHostEngine('target_scheme', {}, false, windows)).toBe('ts')
  })

  it('lets the environment variable cover the three services at once, ahead of the configuration', () => {
    state.config = {
      rust_host_config: { target_scheme: 'rust', custom_skill: 'ts', qapp: 'shadow' }
    }
    for (const service of services)
      expect(
        resolveRustHostEngine(service, { [RUST_HOST_ENGINE_ENV]: 'shadow' }, false, windows)
      ).toBe('shadow')
    expect(
      resolveRustHostEngine('qapp', { [RUST_HOST_ENGINE_ENV]: '  RuSt ' }, false, windows)
    ).toBe('rust')
    expect(resolveRustHostEngine('qapp', { [RUST_HOST_ENGINE_ENV]: 'TS' }, false, windows)).toBe(
      'ts'
    )
    // A value that is not an engine counts as not set, and the configuration decides.
    expect(
      resolveRustHostEngine('target_scheme', { [RUST_HOST_ENGINE_ENV]: 'fast' }, false, windows)
    ).toBe('rust')
    expect(resolveRustHostEngine('qapp', { [RUST_HOST_ENGINE_ENV]: 'fast' }, false, windows)).toBe(
      'shadow'
    )
    expect(resolveRustHostEngine('qapp', { [RUST_HOST_ENGINE_ENV]: '' }, false, windows)).toBe(
      'shadow'
    )
  })

  it.each([
    ['a value that is not an engine', { target_scheme: 'fast' }],
    ['a number', { target_scheme: 2 }],
    ['null', { target_scheme: null }],
    ['a missing field', { custom_skill: 'rust' }],
    ['a string instead of an object', 'rust'],
    ['an array', ['rust']],
    ['null itself', null]
  ])('is ts for a configuration holding %s', (_label, rust_host_config) => {
    state.config = { rust_host_config }
    expect(resolveRustHostEngine('target_scheme', {}, false, windows)).toBe('ts')
  })

  it('is ts when no configuration is loaded at all', () => {
    state.config = {}
    expect(resolveRustHostEngine('qapp', {}, false, windows)).toBe('ts')
    expect(resolveRustHostEngine('qapp', { [RUST_HOST_ENGINE_ENV]: 'rust' }, false, windows)).toBe(
      'rust'
    )
  })

  it('never shadows in a packaged application, whatever else it does', () => {
    state.config = { rust_host_config: { target_scheme: 'shadow' } }
    expect(resolveRustHostEngine('target_scheme', {}, true, windows)).toBe('ts')
    expect(
      resolveRustHostEngine('target_scheme', { [RUST_HOST_ENGINE_ENV]: 'shadow' }, true, windows)
    ).toBe('ts')
    expect(
      resolveRustHostEngine('target_scheme', { [RUST_HOST_ENGINE_ENV]: 'rust' }, true, windows)
    ).toBe('rust')
    expect(resolveRustHostEngine('target_scheme', {}, false, windows)).toBe('shadow')
  })

  it.each(['linux', 'darwin'] as const)('is ts on %s, whatever is configured', (platform) => {
    state.config = { rust_host_config: { target_scheme: 'rust' } }
    expect(
      resolveRustHostEngine('target_scheme', { [RUST_HOST_ENGINE_ENV]: 'rust' }, false, platform)
    ).toBe('ts')
    expect(resolveRustHostEngine('target_scheme', {}, false, platform)).toBe('ts')
  })
})

type Call<T> = RustHostServiceCall<T>
type Answer = { from: string }

const typed = <T>(value: T): T => value

function arrangement(
  engine: RustHostEngine,
  outcome: () => Promise<unknown>,
  extra: Partial<Call<Answer>> = {}
) {
  state.config = { rust_host_config: { target_scheme: engine } }
  const legacy = vi.fn(async () => typed<Answer>({ from: 'legacy' }))
  const rust = vi.fn(async (_client: RustHostClient) => outcome() as Promise<Answer>)
  const afterLoss = vi.fn(async () => typed<Answer>({ from: 'afterLoss' }))
  const client: RustHostClient = { call: () => outcome() }
  const call: Call<Answer> = {
    service: 'target_scheme',
    method: 'targetScheme.list',
    readOnly: true,
    legacy,
    rust,
    afterLoss,
    ...extra
  }
  return { call, legacy, rust, afterLoss, client }
}

describe('runRustHostService', () => {
  beforeEach(() => {
    state.config = {}
    delete process.env[RUST_HOST_ENGINE_ENV]
  })

  it('runs only the TypeScript implementation for ts', async () => {
    const { call, legacy, rust, client } = arrangement('ts', async () => ({ from: 'rust' }))
    await expect(runRustHostService(call, client)).resolves.toEqual({ from: 'legacy' })
    expect(legacy).toHaveBeenCalledTimes(1)
    expect(rust).not.toHaveBeenCalled()
  })

  it('answers with the result of the host for rust', async () => {
    const { call, legacy, rust, client } = arrangement('rust', async () => ({ from: 'rust' }))
    await expect(runRustHostService(call, client)).resolves.toEqual({ from: 'rust' })
    // The rust side gets the shared client, through the wrapper that counts the answers.
    expect(rust).toHaveBeenCalledTimes(1)
    expect(rust.mock.calls[0]![0]).not.toBe(client)
    expect(legacy).not.toHaveBeenCalled()
  })

  it.each([
    'not-found',
    'not-started',
    'starting',
    'disabled',
    'closing',
    'request-too-large'
  ] as const)(
    'runs the TypeScript implementation instead when the host is unavailable: %s',
    async (reason) => {
      const { call, legacy, afterLoss, client } = arrangement('rust', () =>
        Promise.reject(new RustHostUnavailableError(reason))
      )
      await expect(runRustHostService(call, client)).resolves.toEqual({ from: 'legacy' })
      expect(legacy).toHaveBeenCalledTimes(1)
      expect(afterLoss).not.toHaveBeenCalled()
    }
  )

  it.each(['unsupported', 'too-large', 'bad-request'] as const)(
    'runs the TypeScript implementation instead when the host answered %s',
    async (kind) => {
      const { call, legacy, afterLoss, client } = arrangement('rust', () =>
        Promise.reject(
          new RustHostMethodError(kind === 'too-large' ? { kind } : { kind, message: 'x' })
        )
      )
      await expect(runRustHostService(call, client)).resolves.toEqual({ from: 'legacy' })
      expect(legacy).toHaveBeenCalledTimes(1)
      expect(afterLoss).not.toHaveBeenCalled()
    }
  )

  it('says once for each method and reason that the host refused, and nothing of what was asked', async () => {
    const refusals = (): string[] => logs.filter((line) => line.includes('] refused '))
    const ask = async (method: string, error: unknown): Promise<void> => {
      const { call, client } = arrangement('rust', () => Promise.reject(error))
      await expect(runRustHostService({ ...call, method }, client)).resolves.toEqual({
        from: 'legacy'
      })
    }
    logs.length = 0
    const wrong = { kind: 'bad-request', message: 'C:\\somewhere\\secret.json' } as const
    await ask('refusalTest.one', new RustHostMethodError(wrong))
    await ask('refusalTest.one', new RustHostMethodError(wrong))
    await ask('refusalTest.one', new RustHostMethodError({ kind: 'too-large' }))
    await ask('refusalTest.two', new RustHostMethodError(wrong))
    // A host that could not be asked has lines of its own.
    await ask('refusalTest.three', new RustHostUnavailableError('not-started'))
    expect(refusals()).toEqual([
      '[RustHost] refused service=target_scheme method=refusalTest.one reason=bad-request',
      '[RustHost] refused service=target_scheme method=refusalTest.one reason=too-large',
      '[RustHost] refused service=target_scheme method=refusalTest.two reason=bad-request'
    ])
  })

  it('runs afterLoss when the process was lost, and the TypeScript implementation when the call gives none', async () => {
    const { call, legacy, afterLoss, client } = arrangement('rust', () =>
      Promise.reject(new RustHostLostError())
    )
    await expect(runRustHostService(call, client)).resolves.toEqual({ from: 'afterLoss' })
    expect(afterLoss).toHaveBeenCalledTimes(1)
    expect(legacy).not.toHaveBeenCalled()
    await expect(runRustHostService({ ...call, afterLoss: undefined }, client)).resolves.toEqual({
      from: 'legacy'
    })
    expect(legacy).toHaveBeenCalledTimes(1)
  })

  it('answers with whatever afterLoss throws', async () => {
    const failure = new Error('afterLoss failed')
    const { call, legacy, client } = arrangement(
      'rust',
      () => Promise.reject(new RustHostLostError()),
      {
        afterLoss: async () => {
          throw failure
        }
      }
    )
    await expect(runRustHostService(call, client)).rejects.toBe(failure)
    expect(legacy).not.toHaveBeenCalled()
  })

  it('does not redo a write from the start once one of its requests was answered', async () => {
    // First request done (the disk may have moved), second one not sent or not supported.
    for (const second of [
      new RustHostUnavailableError('not-started'),
      new RustHostUnavailableError('request-too-large'),
      new RustHostMethodError({ kind: 'unsupported', message: 'x' }),
      new RustHostMethodError({ kind: 'too-large' }),
      new RustHostMethodError({ kind: 'bad-request', message: 'x' })
    ]) {
      let requests = 0
      const { legacy, afterLoss } = arrangement('rust', async () => ({ from: 'rust' }))
      const client: RustHostClient = {
        call: () => (++requests === 1 ? Promise.resolve({ ok: true }) : Promise.reject(second))
      }
      const call: Call<Answer> = {
        service: 'target_scheme',
        method: 'targetScheme.save',
        readOnly: false,
        legacy,
        afterLoss,
        rust: async (shared) => {
          await shared.call('targetScheme.write', { step: 1 })
          return (await shared.call('targetScheme.write', { step: 2 })) as Answer
        }
      }
      await expect(runRustHostService(call, client)).resolves.toEqual({ from: 'afterLoss' })
      expect(afterLoss).toHaveBeenCalledTimes(1)
      expect(legacy).not.toHaveBeenCalled()
      // Without afterLoss, the TypeScript implementation does the whole call.
      requests = 0
      await expect(runRustHostService({ ...call, afterLoss: undefined }, client)).resolves.toEqual({
        from: 'legacy'
      })
      expect(legacy).toHaveBeenCalledTimes(1)
      // A read is redone from the start: nothing moved on disk.
      requests = 0
      await expect(runRustHostService({ ...call, readOnly: true }, client)).resolves.toEqual({
        from: 'legacy'
      })
      expect(legacy).toHaveBeenCalledTimes(2)
      expect(afterLoss).toHaveBeenCalledTimes(1)
    }
  })

  it('does not take a failed request as a done', async () => {
    // The first request was not sent (closing) and the rust side went on to a second one.
    let requests = 0
    const { legacy, afterLoss } = arrangement('rust', async () => ({ from: 'rust' }))
    const client: RustHostClient = {
      call: () =>
        ++requests === 1
          ? Promise.reject(new RustHostUnavailableError('closing'))
          : Promise.reject(new RustHostUnavailableError('not-started'))
    }
    const call: Call<Answer> = {
      service: 'target_scheme',
      method: 'targetScheme.save',
      readOnly: false,
      legacy,
      afterLoss,
      rust: async (shared) => {
        await shared.call('targetScheme.write', {}).catch(() => undefined)
        return (await shared.call('targetScheme.write', {})) as Answer
      }
    }
    // Nothing was answered with done: nothing moved, so the whole call is simply redone.
    await expect(runRustHostService(call, client)).resolves.toEqual({ from: 'legacy' })
    expect(afterLoss).not.toHaveBeenCalled()
  })

  it('takes one loss among several requests of the call as the loss of the whole call', async () => {
    let requests = 0
    const { legacy, afterLoss } = arrangement('rust', async () => ({ from: 'rust' }))
    const client: RustHostClient = {
      call: () =>
        ++requests === 1 ? Promise.resolve({ ok: true }) : Promise.reject(new RustHostLostError())
    }
    const call: Call<Answer> = {
      service: 'target_scheme',
      method: 'targetScheme.save',
      readOnly: false,
      legacy,
      afterLoss,
      rust: async (shared) => {
        await shared.call('targetScheme.write', { step: 1 })
        return (await shared.call('targetScheme.write', { step: 2 })) as Answer
      }
    }
    await expect(runRustHostService(call, client)).resolves.toEqual({ from: 'afterLoss' })
    expect(requests).toBe(2)
    expect(afterLoss).toHaveBeenCalledTimes(1)
    expect(legacy).not.toHaveBeenCalled()
  })

  it('throws an io, message or thrown answer as the TypeScript implementation would have, and runs nothing else', async () => {
    const { call, legacy, afterLoss, client } = arrangement('rust', () =>
      Promise.reject(
        new RustHostMethodError({ kind: 'message', message: 'target scheme x not found' })
      )
    )
    await expect(runRustHostService(call, client)).rejects.toThrow('target scheme x not found')
    const io = arrangement('rust', () =>
      Promise.reject(
        new RustHostMethodError({
          kind: 'io',
          code: 'EEXIST',
          syscall: 'mkdir',
          path: 'C:\\schemes\\x'
        })
      )
    )
    await expect(runRustHostService(io.call, io.client)).rejects.toMatchObject({
      code: 'EEXIST',
      syscall: 'mkdir',
      path: 'C:\\schemes\\x'
    })
    expect(legacy).not.toHaveBeenCalled()
    expect(afterLoss).not.toHaveBeenCalled()
    expect(io.legacy).not.toHaveBeenCalled()
    const thrown = arrangement('rust', () =>
      Promise.reject(
        new RustHostMethodError({
          kind: 'thrown',
          message: 'bad zip',
          name: 'SafeZipError',
          code: 'EZ'
        })
      )
    )
    await expect(runRustHostService(thrown.call, thrown.client)).rejects.toMatchObject({
      name: 'SafeZipError',
      message: 'bad zip',
      code: 'EZ'
    })
    expect(thrown.legacy).not.toHaveBeenCalled()
    expect(thrown.afterLoss).not.toHaveBeenCalled()
  })

  it('answers with any other error of the rust callback as it is', async () => {
    const failure = new SyntaxError('Unexpected token in answer')
    const { call, legacy, afterLoss, client } = arrangement('rust', () => Promise.reject(failure))
    await expect(runRustHostService(call, client)).rejects.toBe(failure)
    expect(legacy).not.toHaveBeenCalled()
    expect(afterLoss).not.toHaveBeenCalled()
  })

  it('answers with whatever the TypeScript implementation throws', async () => {
    const failure = new Error('legacy failed')
    const legacy = async () => {
      throw failure
    }
    const ts = arrangement('ts', async () => ({ from: 'rust' }), { legacy })
    await expect(runRustHostService(ts.call, ts.client)).rejects.toBe(failure)
    const fallback = arrangement(
      'rust',
      () => Promise.reject(new RustHostUnavailableError('not-found')),
      {
        legacy
      }
    )
    await expect(runRustHostService(fallback.call, fallback.client)).rejects.toBe(failure)
  })
})

describe('shadow', () => {
  const shadowCall = <T>(extra: Partial<Call<T>>): Call<T> => {
    state.config = { rust_host_config: { target_scheme: 'shadow' } }
    return {
      service: 'target_scheme',
      method: 'targetScheme.list',
      readOnly: true,
      ...extra
    } as Call<T>
  }

  beforeEach(() => {
    state.config = {}
    logs.length = 0
  })

  it('runs the TypeScript implementation alone for a write', async () => {
    const legacy = vi.fn(async () => 1)
    const rust = vi.fn(async () => 2)
    const client: RustHostClient = { call: async () => 3 }
    await expect(
      runRustHostService(shadowCall({ readOnly: false, legacy, rust }), client)
    ).resolves.toBe(1)
    expect(rust).not.toHaveBeenCalled()
    expect(logs).toEqual([])
  })

  it('runs both for a read, answers with the TypeScript result and records the kind of difference', async () => {
    const legacy = vi.fn(async () => ({ schemes: ['a', 'b'] }))
    const rust = vi.fn(async () => ({ schemes: ['a', 'b'] }))
    const client: RustHostClient = { call: async () => ({ schemes: ['a', 'b'] }) }
    await expect(runRustHostService(shadowCall({ legacy, rust }), client)).resolves.toEqual({
      schemes: ['a', 'b']
    })
    expect(rust).toHaveBeenCalledWith(client)
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatch(
      /^\[RustHost\] shadow compare service=target_scheme method=targetScheme\.list difference=identical legacyMs=\d+ rustMs=\d+$/
    )
  })

  it('answers with the TypeScript error, after the host ran too', async () => {
    const failure = new Error('legacy failed')
    const legacy = vi.fn(async () => {
      throw failure
    })
    const rust = vi.fn(async () => ({ ok: true }))
    await expect(
      runRustHostService(shadowCall({ legacy, rust }), { call: async () => ({}) })
    ).rejects.toBe(failure)
    expect(rust).toHaveBeenCalledTimes(1)
    expect(logs[0]).toContain('difference=outcome-differs')
  })

  it("sees the host's io answer as the error the TypeScript side would have thrown", async () => {
    const legacy = vi.fn(async () => {
      throw Object.assign(new Error("ENOENT: no such file or directory, open 'C:\\schemes\\x'"), {
        code: 'ENOENT'
      })
    })
    const rust = vi.fn(async () => {
      throw new RustHostMethodError({
        kind: 'io',
        code: 'ENOENT',
        syscall: 'open',
        path: 'C:\\schemes\\x'
      })
    })
    await expect(
      runRustHostService(shadowCall({ legacy, rust }), { call: async () => ({}) })
    ).rejects.toThrow('ENOENT')
    expect(logs[0]).toContain('difference=identical')
  })

  it('leaves out of the comparison what only the clock of the call tells', async () => {
    let clock = 0
    const read = (text: string) => async () => ({ files: [{ text, readAt: (clock += 1) }] })
    const host: RustHostClient = { call: async () => ({}) }
    const call = { legacy: read('a'), clockKeys: ['readAt'] }
    // The caller still gets the whole result of the TypeScript implementation.
    await expect(
      runRustHostService(shadowCall({ ...call, rust: read('a') }), host)
    ).resolves.toEqual({ files: [{ text: 'a', readAt: 1 }] })
    await runRustHostService(shadowCall({ ...call, rust: read('b') }), host)
    await runRustHostService(shadowCall({ legacy: read('a'), rust: read('a') }), host)
    expect(logs.map((line) => /difference=(\S+)/.exec(line)?.[1])).toEqual([
      'identical',
      'content-differs',
      'content-differs'
    ])
  })

  it('compares the two final results', () => {
    expect(compareRustHostShadowResults({ a: [1, 2] }, undefined, { a: [1, 2] }, undefined)).toBe(
      'identical'
    )
    expect(
      compareRustHostShadowResults({ a: [1, 2] }, undefined, { a: [1, 2, 3] }, undefined)
    ).toBe('count-differs')
    expect(
      compareRustHostShadowResults(
        { a: [1, { b: [] }] },
        undefined,
        { a: [1, { b: [1] }] },
        undefined
      )
    ).toBe('count-differs')
    expect(compareRustHostShadowResults({ a: [1, 2] }, undefined, { a: [2, 1] }, undefined)).toBe(
      'content-differs'
    )
    // The comparison is of the JSON text, so the order of keys counts as content.
    expect(compareRustHostShadowResults({ a: 1, b: 2 }, undefined, { b: 2, a: 1 }, undefined)).toBe(
      'content-differs'
    )
    expect(compareRustHostShadowResults({ a: 1, b: 2 }, undefined, { a: 1, b: 2 }, undefined)).toBe(
      'identical'
    )
    expect(compareRustHostShadowResults(undefined, new Error('x'), 1, undefined)).toBe(
      'outcome-differs'
    )
    expect(compareRustHostShadowResults(1, undefined, undefined, new Error('x'))).toBe(
      'outcome-differs'
    )
    expect(compareRustHostShadowResults(undefined, new Error('x'), undefined, new Error('x'))).toBe(
      'identical'
    )
    expect(compareRustHostShadowResults(undefined, new Error('x'), undefined, new Error('y'))).toBe(
      'error-differs'
    )
    expect(
      compareRustHostShadowResults(
        undefined,
        Object.assign(new Error('x'), { code: 'ENOENT' }),
        undefined,
        Object.assign(new Error('x'), { code: 'EEXIST' })
      )
    ).toBe('error-differs')
    expect(compareRustHostShadowResults(undefined, 'plain', undefined, 'plain')).toBe('identical')
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    expect(compareRustHostShadowResults(cyclic, undefined, { self: 1 }, undefined)).toBe(
      'content-differs'
    )
  })
})

describe('through the shared client with a real process', () => {
  let programRoot: string
  const liveChildren: ChildProcess[] = []

  const spawnFixture =
    (mode: string): RustHostSpawn =>
    (_program, _args, options: RustHostSpawnOptions) => {
      const child = spawn(process.execPath, [fixturePath, mode], options)
      liveChildren.push(child)
      return child as unknown as RustHostChild
    }
  const arrange = (mode: string) => {
    const program = path.join(programRoot, RUST_HOST_PROGRAM_NAME)
    setRustHostOptionsForTest({
      spawn: spawnFixture(mode),
      candidates: () => [program],
      platform: 'win32',
      timers: manualTimers().timers
    })
  }
  const listCall = (): Call<unknown> => ({
    service: 'qapp',
    method: 'qapp.list',
    readOnly: true,
    legacy: async () => 'legacy',
    rust: (client) => callRustHost(client, 'qapp.list', { root: 'C:\\private\\qapps' })
  })

  beforeEach(() => {
    programRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'magicpot-rust-host-engine-'))
    const program = path.join(programRoot, RUST_HOST_PROGRAM_NAME)
    fs.writeFileSync(program, 'synthetic host program')
    fs.writeFileSync(
      `${program}.sha256`,
      `${createHash('sha256').update('synthetic host program').digest('hex')}\n`
    )
    process.env[RUST_HOST_ENGINE_ENV] = 'rust'
    logs.length = 0
  })
  afterEach(async () => {
    delete process.env[RUST_HOST_ENGINE_ENV]
    await resetRustHostForTest()
    setRustHostOptionsForTest(undefined)
    for (const child of liveChildren.splice(0)) {
      if (child.exitCode !== null || child.signalCode !== null) continue
      const closed = new Promise<void>((resolve) => void child.once('close', () => resolve()))
      child.kill()
      await closed
    }
    fs.rmSync(programRoot, { recursive: true, force: true })
  })

  it("answers a read with the host's value", async () => {
    arrange('ok')
    await expect(runRustHostService(listCall())).resolves.toEqual({
      method: 'qapp.list',
      params: { root: 'C:\\private\\qapps' }
    })
  })

  it('throws an io answer as the error the TypeScript implementation would have thrown', async () => {
    arrange('error-io')
    await expect(runRustHostService(listCall())).rejects.toMatchObject({
      code: 'ENOENT',
      syscall: 'rename',
      path: 'C:\\old',
      dest: 'C:\\new'
    })
  })

  it('runs the TypeScript implementation when the process is lost, and starts a fresh one next', async () => {
    arrange('die-on-request')
    await expect(runRustHostService(listCall())).resolves.toBe('legacy')
    // The fixture dies on every first request of every process it starts.
    await expect(runRustHostService(listCall())).resolves.toBe('legacy')
    expect(logs.filter((line) => line.includes('lost cause=exit'))).toHaveLength(2)
  })

  it('runs the TypeScript implementation on a system that is not Windows', async () => {
    arrange('ok')
    setRustHostOptionsForTest({ platform: 'linux' })
    await expect(runRustHostService(listCall())).resolves.toBe('legacy')
    expect(logs).toEqual([])
  })

  it('keeps paths, names and content out of the log', async () => {
    arrange('die-on-request')
    await runRustHostService(listCall())
    const text = logs.join('\n')
    expect(text).not.toContain('private')
    expect(text).not.toContain(programRoot)
    expect(text).not.toContain('qapp.list')
    expect(RUST_HOST_PROTOCOL).toBe('magicpot-host/v1')
  })
})
