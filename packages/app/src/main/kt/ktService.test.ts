import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { UPDATE_PROVIDER_OWNER, UPDATE_PROVIDER_REPO } from '@shared/config/viteEnv'
import { mainText } from '../i18n/mainText'

vi.unmock('node:fs')
vi.unmock('node:fs/promises')

// Not the default repository: the address in the message has to follow the update settings.
vi.mock('@shared/config/viteEnv', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@shared/config/viteEnv')>()),
  UPDATE_PROVIDER_OWNER: 'release-owner',
  UPDATE_PROVIDER_REPO: 'release-repo'
}))

const RELEASES_URL = `https://github.com/${UPDATE_PROVIDER_OWNER}/${UPDATE_PROVIDER_REPO}/releases`
const FROM_SOURCE = mainText('kt.notInstalledFromSource', undefined, 'en-US')
// The package published with a release exists for Windows only.
const PACKAGED =
  process.platform === 'win32'
    ? mainText('kt.notInstalled', { url: RELEASES_URL }, 'en-US')
    : 'KohakuTerrarium is not installed.'

const control = vi.hoisted(() => {
  class Control {
    agentFactoryCalls = 0
    runtimeFactoryCalls = 0
    canvasFactoryCalls = 0
    agentConstructorCalls = 0
    runtimeConstructorCalls = 0
    runtimeOptions: Record<string, unknown>[] = []
    lastAgentOptions: Record<string, unknown> | null = null
    closeCalls = 0
    closeError: Error | null = null
    closeGate: Promise<void> | null = null
    failRuntimeConstruct = 0
    failAgentConstruct = 0
    agentGate: Promise<void> | null = null
    agentStarted: (() => void) | null = null
    runtimeGate: Promise<void> | null = null
    runtimeStarted: (() => void) | null = null
    canvasGate: Promise<void> | null = null
    canvasStarted: (() => void) | null = null
    dropTools = 0
    providerAssertions: Array<(name: string) => void> = []
    isDev = true
    projectRoot = ''
    resourceRoot = ''
    userDataDir = ''

    reset(): void {
      this.agentFactoryCalls = 0
      this.runtimeFactoryCalls = 0
      this.canvasFactoryCalls = 0
      this.agentConstructorCalls = 0
      this.runtimeConstructorCalls = 0
      this.runtimeOptions.length = 0
      this.lastAgentOptions = null
      this.closeCalls = 0
      this.closeError = null
      this.closeGate = null
      this.failRuntimeConstruct = 0
      this.failAgentConstruct = 0
      this.agentGate = null
      this.agentStarted = null
      this.runtimeGate = null
      this.runtimeStarted = null
      this.canvasGate = null
      this.canvasStarted = null
      this.dropTools = 0
      this.providerAssertions.length = 0
      this.isDev = true
      this.projectRoot = ''
      this.resourceRoot = ''
      this.userDataDir = ''
    }
  }
  return new Control()
})

const electronFetch = vi.hoisted(() => vi.fn())
vi.mock('electron', () => ({
  app: {
    getPath: (name: string) =>
      name === 'home' ? `${control.userDataDir}-home` : control.userDataDir
  },
  net: { fetch: electronFetch }
}))

vi.mock('../config/buildEnv', () => ({
  isDev: () => control.isDev,
  getBuildEnv: () => ({
    env: {
      build: control.isDev ? 'development' : 'prod',
      platform: 'windows',
      buildMode: 'standard',
      packageVersion: 'test'
    },
    pathMap: {
      file: control.projectRoot,
      resources: control.resourceRoot,
      data: control.userDataDir
    },
    embeddedDefaults: { pythonCmd: '', comfyuiDir: '', comfyuiArgs: [] }
  })
}))

vi.mock('../../../../terrarium-core/src/ktAgent', async () => {
  control.agentFactoryCalls += 1
  function FakeKtAgent(options: Record<string, unknown>): object | Promise<object> {
    control.agentConstructorCalls += 1
    if (control.failAgentConstruct > 0) {
      control.failAgentConstruct -= 1
      throw new Error('agent construct failed')
    }
    control.lastAgentOptions = options
    if (control.agentStarted !== null) control.agentStarted()
    const instance = {
      close(): Promise<void> {
        control.closeCalls += 1
        if (control.closeGate !== null) return control.closeGate
        if (control.closeError !== null) return Promise.reject(control.closeError)
        return Promise.resolve()
      }
    }
    if (control.agentGate !== null) return control.agentGate.then(() => instance)
    return instance
  }
  return { KtAgent: FakeKtAgent }
})

vi.mock('../../../../terrarium-core/src/ktRuntime', async () => {
  control.runtimeFactoryCalls += 1
  if (control.runtimeStarted !== null) control.runtimeStarted()
  if (control.runtimeGate !== null) await control.runtimeGate
  class FakeKtRuntime {
    constructor(options: Record<string, unknown>) {
      control.runtimeConstructorCalls += 1
      if (control.failRuntimeConstruct > 0) {
        control.failRuntimeConstruct -= 1
        throw new Error('runtime construct failed')
      }
      control.runtimeOptions.push(options)
    }
    ensure(): Promise<never> {
      return Promise.reject(new Error('not used'))
    }
    close(): Promise<void> {
      return Promise.resolve()
    }
  }
  return { KtRuntime: FakeKtRuntime }
})

vi.mock('../api/canvasCreativeTools', async () => {
  control.canvasFactoryCalls += 1
  if (control.canvasStarted !== null) control.canvasStarted()
  if (control.canvasGate !== null) await control.canvasGate
  const actual = await vi.importActual<typeof import('../api/canvasCreativeTools')>(
    '../api/canvasCreativeTools'
  )
  return {
    CANVAS_CREATIVE_TOOL_NAMES: actual.CANVAS_CREATIVE_TOOL_NAMES,
    createCanvasCreativeToolProvider: (
      options: Parameters<typeof actual.createCanvasCreativeToolProvider>[0]
    ) => {
      control.providerAssertions.push(options.assertInvocation)
      const provider = actual.createCanvasCreativeToolProvider(options)
      if (control.dropTools > 0) {
        const full = provider.listTools()
        return {
          ...provider,
          listTools: () => full.slice(0, Math.max(0, full.length - control.dropTools))
        }
      }
      return provider
    }
  }
})

type Fixture = {
  root: string
  projectRoot: string
  resourceRoot: string
  pythonPath: string
  serverPath: string
  configPath: string
  gatePath: string
}

type Deferred<T> = {
  promise: Promise<T>
  resolve: (value: T) => void
}

function deferred<T>(): Deferred<T> {
  let resolveFn: ((value: T) => void) | null = null
  const promise = new Promise<T>((resolve) => {
    resolveFn = resolve
  })
  return {
    promise,
    resolve: (value) => {
      if (resolveFn !== null) resolveFn(value)
    }
  }
}

const tempRoots: string[] = []
let fixture: Fixture
let savedPython: string | undefined

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

async function writeFileAt(filePath: string, content = 'x'): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.writeFile(filePath, content, 'utf8')
}

async function createInstallFixture(): Promise<Fixture> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-service-test-'))
  tempRoots.push(root)
  const projectRoot = path.join(root, 'project')
  const resourceRoot = path.join(root, 'resources')
  const pythonPath = path.join(root, 'python.exe')
  const serverPath = path.join(
    projectRoot,
    'vendor',
    'kohakuterrarium',
    'src',
    'kohakuterrarium',
    'serving',
    'desktop',
    'server.py'
  )
  const configPath = path.join(resourceRoot, 'kt', 'creature', 'config.yaml')
  const gatePath = path.join(resourceRoot, 'kt', 'creature', 'magicpot_gate.py')
  await writeFileAt(pythonPath, 'python')
  await writeFileAt(serverPath, 'server')
  await writeFileAt(configPath, 'config')
  await writeFileAt(gatePath, 'gate')
  return { root, projectRoot, resourceRoot, pythonPath, serverPath, configPath, gatePath }
}

type PackagedFixture = {
  appRoot: string
  resourceRoot: string
  ktSourceRoot: string
  creatureSourceDir: string
  pythonPath: string
  serverPath: string
  configPath: string
  gatePath: string
}

/** The layout a packaged build ships, beside the app and under its resources. */
async function createPackagedFixture(
  platform: NodeJS.Platform = process.platform,
  appRoot?: string
): Promise<PackagedFixture> {
  if (appRoot === undefined) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-packaged-test-'))
    tempRoots.push(root)
    appRoot = path.join(root, 'app')
  }
  const resourceRoot = path.join(appRoot, 'packages', 'runtime-assets', 'resources')
  const ktSourceRoot = path.join(appRoot, 'kohakuterrarium')
  const creatureSourceDir = path.join(resourceRoot, 'kt', 'creature')
  const pythonPath =
    platform === 'win32'
      ? path.join(appRoot, 'kt_python', 'python.exe')
      : path.join(appRoot, 'kt_python', 'bin', 'python3')
  const serverPath = path.join(
    ktSourceRoot,
    'src',
    'kohakuterrarium',
    'serving',
    'desktop',
    'server.py'
  )
  const configPath = path.join(creatureSourceDir, 'config.yaml')
  const gatePath = path.join(creatureSourceDir, 'magicpot_gate.py')
  await writeFileAt(pythonPath, 'python')
  await writeFileAt(serverPath, 'server')
  await writeFileAt(configPath, 'config')
  await writeFileAt(gatePath, 'gate')
  return {
    appRoot,
    resourceRoot,
    ktSourceRoot,
    creatureSourceDir,
    pythonPath,
    serverPath,
    configPath,
    gatePath
  }
}

function runPackaged(packaged: PackagedFixture): void {
  control.isDev = false
  control.projectRoot = packaged.appRoot
  control.resourceRoot = packaged.resourceRoot
}

async function rejectionMessage(action: Promise<unknown>): Promise<string> {
  try {
    await action
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  throw new Error('expected operation to fail')
}

async function loadService(): Promise<typeof import('./ktService')> {
  vi.resetModules()
  return import('./ktService')
}

beforeEach(async () => {
  control.reset()
  fixture = await createInstallFixture()
  control.isDev = true
  control.projectRoot = fixture.projectRoot
  control.resourceRoot = fixture.resourceRoot
  control.userDataDir = path.join(fixture.root, 'user-data')
  savedPython = process.env.MAGICPOT_KT_PYTHON
  process.env.MAGICPOT_KT_PYTHON = fixture.pythonPath
})

afterEach(async () => {
  vi.restoreAllMocks()
  if (savedPython === undefined) delete process.env.MAGICPOT_KT_PYTHON
  else process.env.MAGICPOT_KT_PYTHON = savedPython
  for (const root of tempRoots.splice(0).reverse()) {
    await fs.rm(root, { recursive: true, force: true })
  }
})

describe('findKtInstallation', () => {
  it('finds a complete development installation using buildEnv paths and the env python path', async () => {
    const service = await loadService()
    const installation = await service.findKtInstallation()
    expect(installation).toEqual({
      pythonPath: fixture.pythonPath,
      ktSourceRoot: path.join(fixture.projectRoot, 'vendor', 'kohakuterrarium'),
      creatureSourceDir: path.join(fixture.resourceRoot, 'kt', 'creature')
    })
  })

  it('rejects each missing piece and relative python paths with the exact error', async () => {
    const service = await loadService()
    const cases: Array<{
      label: string
      prepare: (current: Fixture) => Promise<void>
      env: (current: Fixture) => Record<string, string | undefined>
    }> = [
      {
        label: 'missing python file',
        prepare: async (current) => fs.rm(current.pythonPath),
        env: (current) => ({ MAGICPOT_KT_PYTHON: current.pythonPath })
      },
      {
        label: 'missing python env',
        prepare: async () => undefined,
        env: () => ({})
      },
      {
        label: 'relative python',
        prepare: async () => undefined,
        env: () => ({ MAGICPOT_KT_PYTHON: path.join('relative', 'python.exe') })
      },
      {
        label: 'missing server.py',
        prepare: async (current) => fs.rm(current.serverPath),
        env: (current) => ({ MAGICPOT_KT_PYTHON: current.pythonPath })
      },
      {
        label: 'missing config.yaml',
        prepare: async (current) => fs.rm(current.configPath),
        env: (current) => ({ MAGICPOT_KT_PYTHON: current.pythonPath })
      },
      {
        label: 'missing magicpot_gate.py',
        prepare: async (current) => fs.rm(current.gatePath),
        env: (current) => ({ MAGICPOT_KT_PYTHON: current.pythonPath })
      }
    ]
    for (const testCase of cases) {
      const current = await createInstallFixture()
      await testCase.prepare(current)
      const message = await rejectionMessage(
        service.findKtInstallation({
          development: true,
          env: testCase.env(current),
          projectRoot: current.projectRoot,
          resourceRoot: current.resourceRoot
        })
      )
      expect(message).toBe(FROM_SOURCE)
    }
  })

  it('treats packaged builds as not installed even when paths and env are present', async () => {
    const service = await loadService()
    control.isDev = false
    expect(await rejectionMessage(service.findKtInstallation())).toBe(PACKAGED)
    expect(
      await rejectionMessage(
        service.findKtInstallation({
          development: false,
          env: { MAGICPOT_KT_PYTHON: fixture.pythonPath },
          projectRoot: fixture.projectRoot,
          resourceRoot: fixture.resourceRoot
        })
      )
    ).toBe(PACKAGED)
  })
})

describe('findKtInstallation in a packaged build', () => {
  it('finds what ships with the app and does not read MAGICPOT_KT_PYTHON', async () => {
    const packaged = await createPackagedFixture()
    runPackaged(packaged)
    const service = await loadService()
    expect(process.env.MAGICPOT_KT_PYTHON).toBe(fixture.pythonPath)
    expect(await service.findKtInstallation()).toEqual({
      pythonPath: packaged.pythonPath,
      ktSourceRoot: packaged.ktSourceRoot,
      creatureSourceDir: packaged.creatureSourceDir
    })
  })

  const missingPieces: Array<[string, 'serverPath' | 'pythonPath' | 'configPath' | 'gatePath']> = [
    ['KT source', 'serverPath'],
    ['Python', 'pythonPath'],
    ['creature config', 'configPath'],
    ['creature gate', 'gatePath']
  ]
  it.each(missingPieces)(
    'is not installed without the bundled %s, whatever the environment says',
    async (_label, missing) => {
      const packaged = await createPackagedFixture()
      await fs.rm(packaged[missing])
      runPackaged(packaged)
      const service = await loadService()
      expect(process.env.MAGICPOT_KT_PYTHON).toBe(fixture.pythonPath)
      expect(await rejectionMessage(service.findKtInstallation())).toBe(PACKAGED)
    }
  )

  it('looks for python.exe on Windows and bin/python3 elsewhere', async () => {
    const service = await loadService()
    const platforms: NodeJS.Platform[] = ['win32', 'linux', 'darwin']
    for (const platform of platforms) {
      const packaged = await createPackagedFixture(platform)
      const installation = await service.findKtInstallation({
        development: false,
        platform,
        projectRoot: packaged.appRoot,
        resourceRoot: packaged.resourceRoot
      })
      expect(installation.pythonPath).toBe(packaged.pythonPath)
    }
    const windowsOnly = await createPackagedFixture('win32')
    expect(
      await rejectionMessage(
        service.findKtInstallation({
          development: false,
          platform: 'linux',
          projectRoot: windowsOnly.appRoot,
          resourceRoot: windowsOnly.resourceRoot
        })
      )
    ).toBe('KohakuTerrarium is not installed.')
  })

  it('tells a release user where the package is, and a source run what it needs', async () => {
    const service = await loadService()
    const nowhere = path.join(fixture.projectRoot, 'nothing-here')
    const platform: NodeJS.Platform = 'win32'
    const lookup = { platform, env: {}, projectRoot: nowhere, resourceRoot: nowhere }

    const release = await rejectionMessage(
      service.findKtInstallation({ ...lookup, development: false })
    )
    expect(release).toContain('https://github.com/release-owner/release-repo/releases')
    expect(release).toContain('-kohakuterrarium.7z')
    expect(release).not.toContain('MAGICPOT_KT_PYTHON')

    const source = await rejectionMessage(
      service.findKtInstallation({ ...lookup, development: true })
    )
    expect(source).toContain('git submodule update --init vendor/kohakuterrarium')
    expect(source).toContain('scripts/kt-python/requirements.lock')
    expect(source).toContain('MAGICPOT_KT_PYTHON')
    expect(source).not.toContain('kohakuterrarium.7z')
  })

  it('is not used in development, which still needs the repository and MAGICPOT_KT_PYTHON', async () => {
    await createPackagedFixture(process.platform, fixture.projectRoot)
    const service = await loadService()
    expect(await service.findKtInstallation()).toMatchObject({
      pythonPath: fixture.pythonPath,
      ktSourceRoot: path.join(fixture.projectRoot, 'vendor', 'kohakuterrarium')
    })
    delete process.env.MAGICPOT_KT_PYTHON
    expect(await rejectionMessage(service.findKtInstallation())).toBe(FROM_SOURCE)
  })

  it('rejects a relative MAGICPOT_KT_PYTHON in development', async () => {
    await createPackagedFixture(process.platform, fixture.projectRoot)
    const service = await loadService()
    process.env.MAGICPOT_KT_PYTHON = 'venv/Scripts/python.exe'
    try {
      expect(await rejectionMessage(service.findKtInstallation())).toBe(FROM_SOURCE)
    } finally {
      process.env.MAGICPOT_KT_PYTHON = fixture.pythonPath
    }
  })
})

describe('Kt service lifecycle', () => {
  it('does not load heavy modules before creation and stops without doing anything', async () => {
    const service = await loadService()
    expect(control.agentFactoryCalls).toBe(0)
    expect(control.runtimeFactoryCalls).toBe(0)
    expect(control.canvasFactoryCalls).toBe(0)

    await service.stopKtAgent()
    expect(control.agentFactoryCalls).toBe(0)
    expect(control.runtimeFactoryCalls).toBe(0)
    expect(control.canvasFactoryCalls).toBe(0)
    expect(await rejectionMessage(service.getKtAgent())).toBe('KohakuTerrarium was stopped.')
  })

  it('creates once for ten simultaneous callers and uses the found installation and userData', async () => {
    const service = await loadService()
    const agents = await Promise.all(Array.from({ length: 10 }, () => service.getKtAgent()))
    for (const agent of agents) expect(agent).toBe(agents[0])
    expect(control.agentFactoryCalls).toBe(1)
    expect(control.runtimeFactoryCalls).toBe(1)
    expect(control.canvasFactoryCalls).toBe(1)
    expect(control.agentConstructorCalls).toBe(1)
    expect(control.runtimeConstructorCalls).toBe(1)
    expect(control.runtimeOptions).toHaveLength(1)
    const options = control.runtimeOptions[0]
    if (options === undefined) throw new Error('missing runtime options')
    expect(options.userDataDir).toBe(control.userDataDir)
    // The user's own folder of skills, and only that one.
    expect(options.personalSkillsDir).toBe(
      path.join(`${control.userDataDir}-home`, '.kohakuterrarium', 'skills')
    )
    expect(options.pythonPath).toBe(fixture.pythonPath)
    expect(options.ktSourceRoot).toBe(path.join(fixture.projectRoot, 'vendor', 'kohakuterrarium'))
    expect(options.creatureSourceDir).toBe(path.join(fixture.resourceRoot, 'kt', 'creature'))
    if (typeof options.fetch !== 'function') throw new Error('missing fetch')
    const answer = new Response('from Electron')
    electronFetch.mockResolvedValueOnce(answer)
    expect(await options.fetch('https://model.example/')).toBe(answer)
    expect(control.lastAgentOptions).toEqual({
      userDataDir: control.userDataDir,
      runtime: expect.any(Object)
    })
  })

  it('passes exactly the 16 canvas tools with descriptions and input schemas and a throwing assertInvocation', async () => {
    const service = await loadService()
    await service.getKtAgent()
    const options = control.runtimeOptions[0]
    if (options === undefined) throw new Error('missing runtime options')
    const tools = options.tools
    if (!Array.isArray(tools)) throw new Error('tools is not an array')
    const actual = await vi.importActual<typeof import('../api/canvasCreativeTools')>(
      '../api/canvasCreativeTools'
    )
    expect(tools).toHaveLength(16)
    expect(tools).toHaveLength(actual.CANVAS_CREATIVE_TOOL_NAMES.length)
    const names: string[] = []
    for (const item of tools) {
      if (!isRecord(item)) throw new Error('tool is not an object')
      const name = item.name
      const description = item.description
      const inputSchema = item.inputSchema
      if (typeof name !== 'string') throw new Error('tool name is not a string')
      if (typeof description !== 'string' || description.trim().length === 0) {
        throw new Error(`tool description missing for ${name}`)
      }
      if (!isRecord(inputSchema)) throw new Error(`tool inputSchema missing for ${name}`)
      names.push(name)
    }
    expect(names).toEqual([...actual.CANVAS_CREATIVE_TOOL_NAMES])
    // Marked as only reading: the ones that only look. Never one that the user is asked about.
    const marked = tools.filter(isRecord).filter((item) => 'readOnly' in item)
    expect(marked.map((item) => [item.name, item.readOnly])).toEqual(
      names
        .filter(
          (name) =>
            ![
              'comfyui.workflow.submit',
              'canvas.export',
              'image.create',
              'video.create',
              'asset.import'
            ].includes(name)
        )
        .map((name) => [name, true])
    )
    expect(marked).toHaveLength(11)
    const assertion = control.providerAssertions[0]
    expect(assertion).toBeTypeOf('function')
    if (assertion === undefined) throw new Error('missing assertInvocation')
    expect(() => assertion('canvas.status')).toThrow()
  })

  it('does not cache failed creation and succeeds after a missing installation file is restored', async () => {
    const service = await loadService()
    await fs.rm(fixture.serverPath)
    expect(await rejectionMessage(service.getKtAgent())).toBe(FROM_SOURCE)
    expect(control.agentFactoryCalls).toBe(0)
    expect(control.runtimeFactoryCalls).toBe(0)

    await writeFileAt(fixture.serverPath, 'server')
    const agent = await service.getKtAgent()
    expect(agent).toBeDefined()
    expect(control.agentConstructorCalls).toBe(1)
  })

  it('throws when the canvas tool list is incomplete and retries successfully when complete', async () => {
    const service = await loadService()
    control.dropTools = 1
    expect(await rejectionMessage(service.getKtAgent())).toBe(
      'KohakuTerrarium canvas tools are incomplete.'
    )
    expect(control.runtimeConstructorCalls).toBe(0)
    expect(control.agentConstructorCalls).toBe(0)

    control.dropTools = 0
    const agent = await service.getKtAgent()
    expect(agent).toBeDefined()
    expect(control.runtimeConstructorCalls).toBe(1)
    expect(control.agentConstructorCalls).toBe(1)
  })

  it('closes a created agent once, is repeatable, and rejects getKtAgent afterwards', async () => {
    const service = await loadService()
    const first = await service.getKtAgent()
    const second = await service.getKtAgent()
    expect(second).toBe(first)

    await service.stopKtAgent()
    expect(control.closeCalls).toBe(1)
    await service.stopKtAgent()
    expect(control.closeCalls).toBe(1)
    expect(await rejectionMessage(service.getKtAgent())).toBe('KohakuTerrarium was stopped.')
  })

  it('waits for an in-progress creation before closing it', async () => {
    const service = await loadService()
    const started = deferred<void>()
    const gate = deferred<void>()
    control.agentStarted = () => started.resolve(undefined)
    control.agentGate = gate.promise

    const creating = service.getKtAgent()
    await started.promise
    const stopping = service.stopKtAgent()
    await Promise.resolve()
    expect(control.closeCalls).toBe(0)
    gate.resolve(undefined)
    const created = await creating
    expect(created).toBeDefined()
    await stopping
    expect(control.agentConstructorCalls).toBe(1)
    expect(control.closeCalls).toBe(1)
    expect(await rejectionMessage(service.getKtAgent())).toBe('KohakuTerrarium was stopped.')
  })

  it('propagates a close failure from stopKtAgent', async () => {
    const service = await loadService()
    await service.getKtAgent()
    const closeError = new Error('close failed exactly')
    control.closeError = closeError
    const error = await (async () => {
      try {
        await service.stopKtAgent()
      } catch (caught) {
        return caught
      }
      throw new Error('expected stop to fail')
    })()
    expect(error).toBe(closeError)
  })

  // Last on purpose: mocked module factories run once, and the lazy-loading test counts them.
  it('creates the agent from what ships with a packaged app', async () => {
    const packaged = await createPackagedFixture()
    runPackaged(packaged)
    const service = await loadService()
    await service.getKtAgent()
    expect(control.runtimeOptions[0]).toMatchObject({
      pythonPath: packaged.pythonPath,
      ktSourceRoot: packaged.ktSourceRoot,
      creatureSourceDir: packaged.creatureSourceDir
    })
  })
})
