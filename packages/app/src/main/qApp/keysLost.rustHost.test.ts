// A quick app whose keys cannot be taken out is not handed to a remote client: the server
// answers 500 with the reason and none of the keys. The old suite (`server.remoteQApp.test.ts`)
// fakes the failure with a spy on `clearQAppKeys` and a stand-in for the class that reads the
// files; here the quick app is on disk and the program reads it, and in one case the failure
// is real: more keys than the masking allows. In the other the clearing throws, as the old
// test makes it; the reading is still the program's.
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_BUILD_ENV, type BuildEnv } from '@shared/config/buildEnv'
import { DEFAULT_CONFIG, type Config } from '@shared/config/config'
import type { Workflow } from '@shared/comfy/types'
import type { QAppCfg } from '@shared/qApp/cfgTypes'
import { resolveWindowsCommandJobHelper } from '../magicAgentPlatform2/toolHost/windowsJobObjectConfinement'
import { RUST_HOST_ENGINE_ENV } from '../rustHost/engine'
import { rustHostProgramCandidates } from '../rustHost/hostProcess'
import {
  closeRustHost,
  resetRustHostForTest,
  setRustHostOptionsForTest
} from '../rustHost/rustHost'

const state = vi.hoisted(() => ({
  config: undefined as unknown,
  env: undefined as unknown,
  /** The requests the program answered. */
  asked: [] as string[],
  /** `clearQAppKeys` as the module has it, behind a spy a test may make throw. */
  clear: undefined as unknown as {
    spy: ReturnType<typeof vi.fn>
    real: (content: never, from: never) => unknown
  }
}))
vi.mock('../rustHost/rustHost', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../rustHost/rustHost')>()
  return {
    ...actual,
    getRustHostClient: () => {
      const client = actual.getRustHostClient()
      return {
        call: async (...request: Parameters<typeof client.call>) => {
          const answer = await client.call(...request)
          state.asked.push(request[0])
          return answer
        }
      }
    }
  }
})
vi.mock('../qApp/qAppKeys', async (importOriginal) => {
  const real = await importOriginal<typeof import('../qApp/qAppKeys')>()
  const spy = vi.fn()
  state.clear = { spy, real: real.clearQAppKeys }
  return { ...real, clearQAppKeys: spy }
})
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: vi.fn() }, net: {} }))
vi.mock('../config/config', () => ({ getConfig: () => state.config }))
vi.mock('../config/buildEnv', () => ({ getBuildEnv: () => state.env }))
vi.mock('../api/svcLLMProxyImpl', () => ({ LLMProxySvcImpl: class {} }))
vi.mock('../assistantRuntime/runtime', () => ({ getAssistantRuntime: vi.fn() }))
vi.mock('../mcp/runtime', () => ({ syncMcpClientManager: vi.fn() }))
vi.mock('../mcp/platform/httpBridge', () => ({
  getConfiguredMcpLegacySseMessagePath: vi.fn(() => '/api/mcp/sse/message'),
  getConfiguredMcpLegacySsePath: vi.fn(() => '/api/mcp/sse'),
  handleMagicPotMcpHttpBridgeRequest: vi.fn(),
  handleMagicPotMcpLegacySseMessageRequest: vi.fn(),
  handleMagicPotMcpLegacySseOpenRequest: vi.fn()
}))
vi.mock('../llmProxy/accessUsage', () => ({ recordLlmProxyAccessUsage: vi.fn() }))
vi.unmock('node:fs')
vi.unmock('node:fs/promises')
vi.setConfig({ testTimeout: 60_000 })

import { QAppSvcImpl } from '../api/svcQAppImpl'
import {
  getLLMProxyServerStatus,
  startLLMProxyServer,
  stopLLMProxyServer
} from '../llmProxy/server'

const candidates = [
  process.env.MAGICPOT_RUST_HOST_PROGRAM,
  ...rustHostProgramCandidates(false)
].filter((candidate): candidate is string => Boolean(candidate))
const program = resolveWindowsCommandJobHelper(candidates)
const required = process.env.MAGICPOT_REQUIRE_RUST_HOST === '1'

const MINE = 'sk-fake-mine-9876543210'
const TYPED = 'sk-fake-typed-0123456789'
const workflow = (key: string): Workflow =>
  ({
    '1': { class_type: 'LlmNode', inputs: { api_key: MINE, note: `key ${MINE}` } },
    '2': { class_type: 'LlmNode', inputs: { api_key: key } }
  }) as unknown as Workflow
const cfg = (key: string): QAppCfg =>
  ({
    icon: '',
    inputs: [{ slot: '2.inputs.api_key', defaultValue: key }],
    requiredModels: [{ name: 'm', url: `https://h.example.com/m?token=${TYPED}` }]
  }) as unknown as QAppCfg

let root = ''
let files = ''

/** Every file of the quick apps, by its path, as it is on the disk. */
async function onDisk(): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const name of (await fs.readdir(files, { recursive: true })).sort()) {
    const full = path.join(files, name)
    if ((await fs.stat(full)).isFile()) out[name] = await fs.readFile(full, 'utf8')
  }
  return out
}

async function serve(): Promise<(token?: string) => Promise<Response>> {
  startLLMProxyServer()
  await vi.waitFor(() => expect(getLLMProxyServerStatus().port).toBeGreaterThan(0), {
    timeout: 3000,
    interval: 10
  })
  const url = `http://127.0.0.1:${getLLMProxyServerStatus().port}/api/qapps/get?key=demo`
  return (token?: string) =>
    fetch(url, {
      signal: AbortSignal.timeout(20_000),
      headers: { Connection: 'close', ...(token ? { Authorization: `Bearer ${token}` } : {}) }
    })
}

it.runIf(required)('the program is there, as MAGICPOT_REQUIRE_RUST_HOST=1 demands', () => {
  expect(program, candidates.join(', ')).toBeTruthy()
})

describe.runIf(program)('a quick app whose keys cannot be taken out, read by the program', () => {
  beforeEach(async () => {
    for (const method of ['log', 'info'] as const)
      vi.spyOn(console, method).mockImplementation(() => {})
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'magicpot-qapp-keys-lost-'))
    const env: BuildEnv = {
      ...DEFAULT_BUILD_ENV,
      env: { ...DEFAULT_BUILD_ENV.env, build: 'prod', packageVersion: 'test' },
      pathMap: { resources: root, file: path.join(root, 'file'), data: path.join(root, 'data') }
    }
    files = path.join(root, 'data')
    const config = structuredClone(DEFAULT_CONFIG) as Config
    config.local_llm_server_config = {
      ...config.local_llm_server_config,
      enable_server: true,
      bind_host: '127.0.0.1',
      port: 0,
      access_tokens: [{ id: 'client', label: 'Client', token: 'proxy-secret', resource_scope: 's' }]
    }
    config.llm_config.api_profiles = [
      { id: 'p', model_name: 'm', base_url: 'https://provider.invalid/v1', api_key: MINE }
    ]
    state.config = config
    state.env = env
    vi.stubEnv(RUST_HOST_ENGINE_ENV, 'rust')
    setRustHostOptionsForTest({ candidates: () => candidates, waitForStart: true })
    state.asked = []
    state.clear.spy.mockReset().mockImplementation(state.clear.real)
  })

  afterEach(async () => {
    stopLLMProxyServer()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    await resetRustHostForTest()
    await fs.rm(root, { recursive: true, force: true })
  })

  afterAll(async () => {
    await closeRustHost()
  })

  it('is not sent when clearing it says it could not: more keys than the masking allows', async () => {
    // One key per node, all different: more than the masker will learn.
    const many: Record<string, unknown> = {}
    for (let n = 0; n < 520; n += 1)
      many[String(n)] = { class_type: 'LlmNode', inputs: { api_key: `sk-fake-many-${n}` } }
    await new QAppSvcImpl().saveQAppCfg({
      key: 'demo',
      cfg: cfg(TYPED),
      workflow: many as unknown as Workflow
    })
    expect(state.asked.length).toBeGreaterThan(0)
    state.asked = []
    const before = await onDisk()
    expect(Object.values(before).join('\n')).toContain('sk-fake-many-519')

    const response = await (await serve())('proxy-secret')
    const text = await response.text()
    expect(response.status).toBe(500)
    expect(text).toContain('could not make sure the keys were removed')
    expect(text).not.toContain('sk-fake-')
    expect(state.asked).toContain('qapp.get')
    expect(await onDisk()).toEqual(before)
  })

  it('is not sent when clearing it throws', async () => {
    await new QAppSvcImpl().saveQAppCfg({ key: 'demo', cfg: cfg(TYPED), workflow: workflow(TYPED) })
    state.asked = []
    const before = await onDisk()
    state.clear.spy.mockImplementationOnce(() => {
      throw new Error(`no ${TYPED}`)
    })

    const response = await (await serve())('proxy-secret')
    const text = await response.text()
    expect(response.status).toBe(500)
    expect(text).toContain('could not make sure the keys were removed')
    expect(text).not.toContain(MINE)
    expect(text).not.toContain(TYPED)
    expect(state.asked).toContain('qapp.get')
    expect(await onDisk()).toEqual(before)
  })
})
