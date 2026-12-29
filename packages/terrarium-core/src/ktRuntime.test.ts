import http from 'node:http'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.unmock('node:fs')
vi.unmock('node:fs/promises')

// The real functions, with the looks counted and a copy that a test can hold up.
const creature = vi.hoisted(() => ({ looks: 0, holdCopy: null as Promise<void> | null }))
vi.mock('./ktCreatureFiles', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./ktCreatureFiles')>()
  return {
    findKtCreatureChange: (options: Parameters<typeof actual.findKtCreatureChange>[0]) => {
      creature.looks += 1
      return actual.findKtCreatureChange(options)
    },
    syncKtCreature: async (options: Parameters<typeof actual.syncKtCreature>[0]) => {
      await creature.holdCopy
      return actual.syncKtCreature(options)
    }
  }
})

import {
  KtRuntime,
  type KtRuntimeProcess,
  type KtRuntimeTesting,
  type KtRunning
} from './ktRuntime'
import type { KtProcessOptions, KtProcessState, KtStartResult } from './ktProcess'
import type { KtCanvasTool } from './ktCanvasServer'
import { KtClient } from './ktClient'

const tempRoots: string[] = []
const runtimes: KtRuntime[] = []

const tools: readonly KtCanvasTool[] = [
  {
    name: 'canvas.status',
    description: 'status',
    inputSchema: { type: 'object', properties: {} }
  }
]

const makeRoot = async (): Promise<string> => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-runtime-test-'))
  tempRoots.push(root)
  return root
}

const writeFile = async (root: string, relative: string, content: string): Promise<void> => {
  const filePath = path.join(root, ...relative.split('/'))
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.writeFile(filePath, content, 'utf8')
}

const makeSourceDir = async (root: string, content = 'cfg-1'): Promise<string> => {
  const source = path.join(root, 'creature-source')
  await fs.mkdir(source, { recursive: true })
  await writeFile(source, 'config.yaml', `${content}\n`)
  await writeFile(source, 'magicpot_gate.py', 'gate\n')
  return source
}

const makeTesting = async (
  overrides: KtRuntimeTesting = {}
): Promise<{
  runtime: KtRuntime
  root: string
  source: string
  userData: string
}> => {
  const root = await makeRoot()
  const source = await makeSourceDir(root)
  const userData = path.join(root, 'user-data')
  const runtime = new KtRuntime(
    {
      userDataDir: userData,
      pythonPath: path.join(root, 'python'),
      ktSourceRoot: path.join(root, 'kt-source'),
      creatureSourceDir: source,
      tools,
      fetch,
      personalSkillsDir: path.join(root, 'my-skills')
    },
    overrides
  )
  runtimes.push(runtime)
  return { runtime, root, source, userData }
}

const isPortClosed = (url: string): Promise<boolean> =>
  new Promise((resolve) => {
    const target = new URL(url)
    const request = http.request(
      {
        hostname: target.hostname,
        port: Number(target.port),
        path: target.pathname + target.search,
        method: 'GET'
      },
      (response) => {
        response.resume()
        resolve(false)
      }
    )
    request.on('error', () => resolve(true))
    request.end()
  })

const deferred = <T>() => {
  let resolveValue: (value: T) => void = () => undefined
  let rejectValue: (reason: unknown) => void = () => undefined
  const promise = new Promise<T>((resolve, reject) => {
    resolveValue = resolve
    rejectValue = reject
  })
  return {
    promise,
    resolve: (value: T) => resolveValue(value),
    reject: (reason: unknown) => rejectValue(reason)
  }
}

class FakeProcess implements KtRuntimeProcess {
  state: KtProcessState = { status: 'stopped' }
  startCalls = 0
  stopCalls = 0
  readonly options: KtProcessOptions
  private readonly onStart: (
    process: FakeProcess,
    options: KtProcessOptions
  ) => Promise<KtStartResult>
  private readonly onStop: (process: FakeProcess, options: KtProcessOptions) => Promise<void>

  constructor(
    options: KtProcessOptions,
    index: number,
    onStart?: (process: FakeProcess, options: KtProcessOptions) => Promise<KtStartResult>,
    onStop?: (process: FakeProcess, options: KtProcessOptions) => Promise<void>
  ) {
    this.options = options
    this.onStart =
      onStart ??
      (async (_process, _options) => ({
        baseUrl: `http://127.0.0.1:${20000 + index}`,
        hostToken: `kt-host-token-${index}`
      }))
    this.onStop = onStop ?? (async () => undefined)
  }

  getState(): KtProcessState {
    return this.state
  }

  async start(): Promise<KtStartResult> {
    this.startCalls += 1
    this.state = { status: 'starting' }
    try {
      const result = await this.onStart(this, this.options)
      this.state = { status: 'running', baseUrl: result.baseUrl, pid: 1000 + this.startCalls }
      return result
    } catch (error) {
      this.state = { status: 'stopped', reason: 'startup-failed' }
      throw error
    }
  }

  async stop(): Promise<void> {
    this.stopCalls += 1
    try {
      await this.onStop(this, this.options)
    } finally {
      this.state = { status: 'stopped', reason: 'requested' }
    }
  }

  exit(): void {
    this.state = { status: 'stopped', reason: 'exited' }
  }
}

type ProcessHarness = {
  processes: FakeProcess[]
  processOptions: KtProcessOptions[]
  clientOptions: Array<{ baseUrl: string; hostToken: string }>
  clients: KtClient[]
  testing: KtRuntimeTesting
}

const makeProcessHarness = (options?: {
  onStart?: (
    process: FakeProcess,
    options: KtProcessOptions,
    index: number
  ) => Promise<KtStartResult>
  onStop?: (process: FakeProcess, options: KtProcessOptions) => Promise<void>
  afterSync?: () => Promise<void>
  createClient?: (options: { baseUrl: string; hostToken: string }) => KtClient
}): ProcessHarness => {
  const processes: FakeProcess[] = []
  const processOptions: KtProcessOptions[] = []
  const clientOptions: Array<{ baseUrl: string; hostToken: string }> = []
  const clients: KtClient[] = []
  const onStart = options?.onStart
  const onStop = options?.onStop
  const createClient = options?.createClient
  const testing: KtRuntimeTesting = {
    createProcess: (processConfig) => {
      const index = processes.length
      processOptions.push(processConfig)
      const process = new FakeProcess(
        processConfig,
        index,
        onStart === undefined
          ? undefined
          : (current, currentOptions) => onStart(current, currentOptions, index),
        onStop
      )
      processes.push(process)
      return process
    },
    createClient: (clientConfig) => {
      clientOptions.push(clientConfig)
      const client =
        createClient === undefined ? new KtClient(clientConfig) : createClient(clientConfig)
      clients.push(client)
      return client
    },
    ...(options?.afterSync === undefined ? {} : { afterSync: options.afterSync })
  }
  return { processes, processOptions, clientOptions, clients, testing }
}

const isHexToken = (value: string): boolean => /^[0-9a-f]{64}$/.test(value)

const rejectionOf = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('promise unexpectedly resolved')
}

afterEach(async () => {
  creature.holdCopy = null
  for (const runtime of runtimes.splice(0).reverse()) {
    await runtime.close().catch(() => undefined)
  }
  for (const root of tempRoots.splice(0).reverse()) {
    await fs.rm(root, { recursive: true, force: true })
  }
})

describe("KtRuntime and the agent's folder", () => {
  const start = async () => {
    const harness = makeProcessHarness()
    const made = await makeTesting(harness.testing)
    return { ...made, harness, running: await made.runtime.ensure() }
  }
  const file = (running: KtRunning, name: string): string => path.join(running.creaturePath, name)
  const RESTORED = /已经恢复。请重启 MagicPot 再继续。 \/ .*have been restored\. Restart MagicPot /
  const NOT_RESTORED =
    /没能恢复。请重启 MagicPot 再继续。 \/ .*could not be restored\. Restart MagicPot /

  it('finds nothing while the folder is as shipped', async () => {
    const { running } = await start()
    for (let turn = 0; turn < 3; turn += 1) {
      await running.restoreCreature()
      expect(await running.creatureTrouble()).toBeNull()
    }
  })

  it.each(['config.yaml', 'magicpot_gate.py', 'added.py'])(
    'keeps the reason after the copy has put a changed %s back',
    async (name) => {
      const { running, root } = await start()
      await fs.writeFile(file(running, name), 'changed by another\n')
      await running.restoreCreature()
      expect(await fs.readdir(running.creaturePath)).toEqual(['config.yaml', 'magicpot_gate.py'])
      expect(await fs.readFile(file(running, 'magicpot_gate.py'), 'utf8')).toBe('gate\n')
      const reason = await running.creatureTrouble()
      expect(reason).toMatch(RESTORED)
      expect(reason).not.toContain(path.basename(root))
      // Another conversation is made meanwhile, in a folder that is in order again.
      await running.restoreCreature()
      expect(await running.creatureTrouble()).toBe(reason)
    }
  )

  it('notices a change at the turn itself, puts the file back and keeps saying so', async () => {
    const { running } = await start()
    await fs.writeFile(file(running, 'magicpot_gate.py'), 'changed by another\n')
    expect(await running.creatureTrouble()).toMatch(RESTORED)
    expect(await fs.readFile(file(running, 'magicpot_gate.py'), 'utf8')).toBe('gate\n')
    expect(await running.creatureTrouble()).toMatch(RESTORED)
  })

  it('keeps the reason when the copy fails, and says that it failed', async () => {
    const { running, root } = await start()
    // A file where the folder should be, which the copy does not remove.
    await fs.rm(running.creaturePath, { recursive: true })
    await fs.writeFile(running.creaturePath, 'in the way\n')
    const error = await rejectionOf(running.restoreCreature())
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toMatch(NOT_RESTORED)
    expect((error as Error).message).not.toContain(path.basename(root))
    expect(await running.creatureTrouble()).toMatch(NOT_RESTORED)
    await fs.rm(running.creaturePath)
    expect(await running.creatureTrouble()).toMatch(RESTORED)
  })

  it('remembers a change whose copy failed, though the folder is in order by the next look', async () => {
    const { running, source } = await start()
    await fs.rm(running.creaturePath, { recursive: true })
    await fs.writeFile(running.creaturePath, 'in the way\n')
    await rejectionOf(running.restoreCreature())
    // Put right by somebody else, before anything looks again.
    await fs.rm(running.creaturePath)
    await fs.cp(source, running.creaturePath, { recursive: true })
    expect(await running.creatureTrouble()).toMatch(RESTORED)
  })

  it('starts clean in a new run of KohakuTerrarium', async () => {
    const { runtime, running, harness } = await start()
    await fs.writeFile(file(running, 'config.yaml'), 'changed by another\n')
    await running.restoreCreature()
    expect(await running.creatureTrouble()).toMatch(RESTORED)
    harness.processes[0]!.exit()
    const next = await runtime.ensure()
    expect(next.generation).toBe(2)
    await next.restoreCreature()
    expect(await next.creatureTrouble()).toBeNull()
  })

  it('lets calls that come at once wait for each other', async () => {
    const { running } = await start()
    await fs.writeFile(file(running, 'config.yaml'), 'changed by another\n')
    const held = deferred<void>()
    creature.holdCopy = held.promise
    creature.looks = 0
    const restored = running.restoreCreature()
    const asked = running.creatureTrouble()
    await vi.waitFor(() => expect(creature.looks).toBe(1))
    await new Promise((resolve) => setTimeout(resolve, 100))
    // The second call has not looked yet: it would see a folder in the middle of being copied.
    expect(creature.looks).toBe(1)
    creature.holdCopy = null
    held.resolve()
    await restored
    expect(await asked).toMatch(RESTORED)
  })
})

describe('KtRuntime startup', () => {
  it.each([
    ['for the Python MagicPot packed', true],
    ['for any other Python', false]
  ])('says whether extensions may install libraries: %s', async (_name, packed) => {
    const harness = makeProcessHarness()
    const { runtime, root } = await makeTesting(harness.testing)
    // The Python of these tests stands directly in the root folder.
    if (packed) {
      await writeFile(root, 'installed-by.json', '{"manager":"winget","package":"MagicPot"}\n')
      await writeFile(root, 'pip.ini', '[install]\nignore-installed = true\n')
    }
    await writeFile(root, 'kt-source/src/kohakuterrarium/launcher/package_install.py', '')
    expect((await runtime.ensure()).ownLibraries).toBe(packed)
  })

  // The panel relies on this before it shows the variables of an agent.
  it('knows the four secrets of a run by their values, and not its two addresses', async () => {
    const harness = makeProcessHarness()
    const { runtime } = await makeTesting(harness.testing)
    const running = await runtime.ensure()
    const [options] = harness.processOptions
    const [client] = harness.clientOptions
    if (options === undefined || client === undefined) throw new Error('nothing was started')
    const redact = running.redact
    if (redact === undefined) throw new Error('no redaction')
    for (const secret of [
      client.hostToken,
      options.modelToken,
      options.canvasToken,
      options.ticketKey
    ])
      expect(redact(`x=${secret};`)).toBe('x=[REDACTED];')
    for (const address of [options.modelUrl, options.canvasUrl])
      expect(redact(address)).toBe(address)
  })

  it('does nothing in the constructor and starts config, services, process, and client on first ensure', async () => {
    const harness = makeProcessHarness()
    const { runtime, userData } = await makeTesting(harness.testing)
    await expect(fs.stat(path.join(userData, 'kt', 'creature'))).rejects.toThrow()
    expect(harness.processes).toHaveLength(0)
    expect(harness.clients).toHaveLength(0)

    const running = await runtime.ensure()
    expect(running.generation).toBe(1)
    expect(running.creaturePath).toBe(path.join(userData, 'kt', 'creature'))
    expect(await fs.readFile(path.join(running.creaturePath, 'config.yaml'), 'utf8')).toContain(
      'cfg-1'
    )
    expect(harness.processes).toHaveLength(1)
    expect(harness.clients).toHaveLength(1)
    expect(running.client).toBe(harness.clients[0])
    expect(running.relay.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/)
    expect(running.canvas.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)

    const processOptions = harness.processOptions[0]
    if (processOptions === undefined) throw new Error('missing process options')
    expect(processOptions.modelUrl).toBe(running.relay.url)
    expect(processOptions.canvasUrl).toBe(running.canvas.url)
    expect(processOptions.personalSkillsDir).toBe(path.join(path.dirname(userData), 'my-skills'))
    const tokens = [processOptions.modelToken, processOptions.canvasToken, processOptions.ticketKey]
    expect(tokens.every(isHexToken)).toBe(true)
    expect(new Set(tokens).size).toBe(3)
    expect(tokens.some((token) => processOptions.modelUrl.includes(token))).toBe(false)
    expect(tokens.some((token) => processOptions.canvasUrl.includes(token))).toBe(false)

    const same = await runtime.ensure()
    expect(same).toBe(running)
    expect(harness.processes).toHaveLength(1)
    expect(harness.clients).toHaveLength(1)
  })

  it('coalesces concurrent ensure calls into one startup and returns the same result', async () => {
    const gate = deferred<KtStartResult>()
    const startEntered = deferred<void>()
    const harness = makeProcessHarness({
      onStart: async () => {
        startEntered.resolve()
        return gate.promise
      }
    })
    const { runtime } = await makeTesting(harness.testing)
    const first = runtime.ensure()
    const second = runtime.ensure()
    await startEntered.promise
    expect(harness.processes).toHaveLength(1)
    gate.resolve({ baseUrl: 'http://127.0.0.1:20100', hostToken: 'kt-host-token' })
    const [a, b] = await Promise.all([first, second])
    expect(a).toBe(b)
    expect(a.generation).toBe(1)
    expect(harness.processes).toHaveLength(1)
  })

  it('returns the in-flight restart task instead of the old client while the replacement process is already running', async () => {
    const firstProcesses: FakeProcess[] = []
    let secondState: KtProcessState = { status: 'stopped' }
    const secondRunning = deferred<void>()
    const secondReturn = deferred<KtStartResult>()
    const secondProcess: KtRuntimeProcess = {
      getState: () => secondState,
      start: async () => {
        secondState = { status: 'starting' }
        secondState = { status: 'running', baseUrl: 'http://127.0.0.1:20200', pid: 2 }
        secondRunning.resolve()
        return await secondReturn.promise
      },
      stop: async () => {
        secondState = { status: 'stopped', reason: 'requested' }
      }
    }
    let processCount = 0
    let clientCount = 0
    const testing: KtRuntimeTesting = {
      createProcess: (processOptions) => {
        processCount += 1
        if (processCount === 1) {
          const first = new FakeProcess(processOptions, 0)
          firstProcesses.push(first)
          return first
        }
        return secondProcess
      },
      createClient: (clientOptions) => {
        clientCount += 1
        return new KtClient(clientOptions)
      }
    }
    const { runtime } = await makeTesting(testing)
    const first = await runtime.ensure()
    expect(first.generation).toBe(1)
    const firstProcess = firstProcesses[0]
    if (firstProcess === undefined) throw new Error('missing first process')
    firstProcess.exit()
    const restart = runtime.ensure()
    await secondRunning.promise
    const concurrent = runtime.ensure()
    secondReturn.resolve({ baseUrl: 'http://127.0.0.1:20200', hostToken: 'kt-host-token-2' })
    const [a, b] = await Promise.all([restart, concurrent])
    expect(a).toBe(b)
    expect(a.generation).toBe(2)
    expect(a.client).not.toBe(first.client)
    expect(clientCount).toBe(2)
  })

  it('restarts an exited KT process, resyncs config, reuses services, and increments generation with a new client', async () => {
    const harness = makeProcessHarness()
    const { runtime, source } = await makeTesting(harness.testing)
    const first = await runtime.ensure()
    const firstProcess = harness.processes[0]
    if (firstProcess === undefined) throw new Error('missing process')
    expect(first.generation).toBe(1)

    await writeFile(source, 'config.yaml', 'cfg-2\n')
    firstProcess.exit()
    const second = await runtime.ensure()
    expect(second.generation).toBe(2)
    expect(second.relay).toBe(first.relay)
    expect(second.canvas).toBe(first.canvas)
    expect(second.client).not.toBe(first.client)
    expect(harness.processes).toHaveLength(2)
    expect(harness.clients).toHaveLength(2)
    expect(harness.processOptions).toHaveLength(2)
    expect(await fs.readFile(path.join(second.creaturePath, 'config.yaml'), 'utf8')).toContain(
      'cfg-2'
    )
    const firstOptions = harness.processOptions[0]
    const secondOptions = harness.processOptions[1]
    if (firstOptions === undefined || secondOptions === undefined) {
      throw new Error('missing process options')
    }
    expect(firstOptions.modelToken).toBe(secondOptions.modelToken)
    expect(firstOptions.canvasToken).toBe(secondOptions.canvasToken)
    expect(firstOptions.ticketKey).toBe(secondOptions.ticketKey)
    const firstClient = harness.clientOptions[0]
    const secondClient = harness.clientOptions[1]
    if (firstClient === undefined || secondClient === undefined) {
      throw new Error('missing client options')
    }
    expect(firstClient.hostToken).not.toBe(secondClient.hostToken)
  })

  it('cleans up ports and services after a startup failure, sanitizes secrets, and allows retry', async () => {
    const control = deferred<void>()
    let attempt = 0
    const harness = makeProcessHarness({
      onStart: async (_process, options) => {
        attempt += 1
        if (attempt === 1) {
          await control.promise
          throw new Error(
            `start failed ${options.modelToken} ${options.canvasToken} ${options.ticketKey}`
          )
        }
        return { baseUrl: 'http://127.0.0.1:20300', hostToken: 'kt-host-token-retry' }
      }
    })
    const { runtime, source } = await makeTesting(harness.testing)
    const first = runtime.ensure()
    const second = runtime.ensure()
    await new Promise<void>((resolve) => setImmediate(resolve))
    control.resolve()
    const [errorA, errorB] = await Promise.all([rejectionOf(first), rejectionOf(second)])
    expect(errorA).toBe(errorB)
    expect(errorA).toBeInstanceOf(Error)
    const failedOptions = harness.processOptions[0]
    if (failedOptions === undefined) throw new Error('missing failed process options')
    const tokens = [failedOptions.modelToken, failedOptions.canvasToken, failedOptions.ticketKey]
    if (errorA instanceof Error) {
      expect(errorA.message).toContain('[REDACTED]')
      for (const token of tokens) expect(errorA.message).not.toContain(token)
    }
    expect(await isPortClosed(failedOptions.modelUrl)).toBe(true)
    expect(await isPortClosed(failedOptions.canvasUrl)).toBe(true)

    await writeFile(source, 'config.yaml', 'cfg-after-failure\n')
    const recovered = await runtime.ensure()
    expect(recovered.generation).toBe(1)
    expect(harness.processes).toHaveLength(2)
    expect(await fs.readFile(path.join(recovered.creaturePath, 'config.yaml'), 'utf8')).toContain(
      'cfg-after-failure'
    )
  })
})

describe('KtRuntime close and startup cancellation', () => {
  it('closes running services and ports idempotently and rejects later ensure calls', async () => {
    const harness = makeProcessHarness()
    const { runtime } = await makeTesting(harness.testing)
    const running = await runtime.ensure()
    const process = harness.processes[0]
    if (process === undefined) throw new Error('missing process')

    const firstClose = runtime.close()
    const secondClose = runtime.close()
    expect(firstClose).toBe(secondClose)
    await firstClose
    expect(process.stopCalls).toBe(1)
    expect(await isPortClosed(running.relay.url)).toBe(true)
    expect(await isPortClosed(running.canvas.url)).toBe(true)
    await expect(runtime.ensure()).rejects.toThrow('KT runtime is closed.')
  })

  it('waits for a startup paused after config sync and rejects its ensure callers', async () => {
    const syncGate = deferred<void>()
    const entered = deferred<void>()
    const harness = makeProcessHarness({
      afterSync: async () => {
        entered.resolve()
        await syncGate.promise
      }
    })
    const { runtime } = await makeTesting(harness.testing)
    const ensurePromise = runtime.ensure()
    let ensureSettled = false
    const ensureFailure = ensurePromise.then(
      () => {
        ensureSettled = true
        return null
      },
      (error: unknown) => {
        ensureSettled = true
        return error
      }
    )
    await entered.promise
    let ensureSettledWhenCloseResolved = false
    const closePromise = runtime.close().then(() => {
      ensureSettledWhenCloseResolved = ensureSettled
    })
    syncGate.resolve()
    await closePromise
    const error = await ensureFailure
    expect(ensureSettledWhenCloseResolved).toBe(true)
    expect(error).toBeInstanceOf(Error)
    if (error instanceof Error) expect(error.message).toBe('KT runtime is closed.')
    expect(harness.processes).toHaveLength(0)
    expect(harness.clients).toHaveLength(0)
  })

  it('stops a startup paused inside KT process start, closes both ports, and rejects ensure callers', async () => {
    const startGate = deferred<KtStartResult>()
    const startEntered = deferred<void>()
    const harness = makeProcessHarness({
      onStart: async () => {
        startEntered.resolve()
        return startGate.promise
      },
      onStop: async () => undefined
    })
    const { runtime } = await makeTesting(harness.testing)
    const ensurePromise = runtime.ensure()
    const ensureFailure = rejectionOf(ensurePromise)
    await startEntered.promise
    const process = harness.processes[0]
    if (process === undefined) throw new Error('missing process')
    expect(process.startCalls).toBe(1)
    const closePromise = runtime.close()
    process.exit()
    startGate.reject(new Error('KT startup was stopped.'))
    await closePromise
    const error = await ensureFailure
    expect(error).toBeInstanceOf(Error)
    if (error instanceof Error) expect(error.message).toBe('KT runtime is closed.')
    expect(process.stopCalls).toBe(1)
    expect(await isPortClosed(process.options.modelUrl)).toBe(true)
    expect(await isPortClosed(process.options.canvasUrl)).toBe(true)
  })

  it('sanitizes a KT host token thrown during client creation and closes the started resources', async () => {
    const harness = makeProcessHarness({
      createClient: (clientOptions) => {
        throw new Error(`client failed ${clientOptions.hostToken}`)
      }
    })
    const { runtime } = await makeTesting(harness.testing)
    const error = await rejectionOf(runtime.ensure())
    expect(error).toBeInstanceOf(Error)
    if (error instanceof Error) {
      expect(error.message).toContain('[REDACTED]')
      expect(error.message).not.toContain('kt-host-token-0')
    }
    const processOptions = harness.processOptions[0]
    if (processOptions === undefined) throw new Error('missing process options')
    expect(await isPortClosed(processOptions.modelUrl)).toBe(true)
    expect(await isPortClosed(processOptions.canvasUrl)).toBe(true)
  })

  it('still closes canvas and relay after a process stop failure and sanitizes the error', async () => {
    const capturedOptions: KtProcessOptions[] = []
    const harness = makeProcessHarness({
      onStop: async (_process, options) => {
        capturedOptions.push(options)
        throw new Error(
          `stop failed ${options.modelToken} ${options.canvasToken} ${options.ticketKey}`
        )
      }
    })
    const { runtime } = await makeTesting(harness.testing)
    const running = await runtime.ensure()
    const error = await rejectionOf(runtime.close())
    expect(error).toBeInstanceOf(Error)
    if (error instanceof Error) {
      expect(error.message).toContain('[REDACTED]')
      const failedOptions = capturedOptions[0]
      if (failedOptions !== undefined) {
        expect(error.message).not.toContain(failedOptions.modelToken)
        expect(error.message).not.toContain(failedOptions.canvasToken)
        expect(error.message).not.toContain(failedOptions.ticketKey)
      }
    }
    expect(await isPortClosed(running.relay.url)).toBe(true)
    expect(await isPortClosed(running.canvas.url)).toBe(true)
    await expect(runtime.ensure()).rejects.toThrow('KT runtime is closed.')
  })
})
