// The keys of a quick app when the real Rust host reads and writes it: a remote client is never
// given one, and a copy whose keys were removed never replaces the one that has them. The tests of
// the two services use a stand-in for the class that reads the files; here the files are real.
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_BUILD_ENV, type BuildEnv } from '@shared/config/buildEnv'
import { DEFAULT_CONFIG, type Config } from '@shared/config/config'
import { MASKED_KEY } from '@shared/comfy/maskedKey'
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
  asked: [] as string[]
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

it.runIf(required)('the program is there, as MAGICPOT_REQUIRE_RUST_HOST=1 demands', () => {
  expect(program, candidates.join(', ')).toBeTruthy()
})

describe.runIf(program)('the keys of a quick app, its files read and written by the host', () => {
  beforeEach(async () => {
    for (const method of ['log', 'info'] as const)
      vi.spyOn(console, method).mockImplementation(() => {})
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'magicpot-qapp-keys-'))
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
    await new QAppSvcImpl().saveQAppCfg({ key: 'demo', cfg: cfg(TYPED), workflow: workflow(TYPED) })
    expect(state.asked.length).toBeGreaterThan(0)
    state.asked = []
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

  it('a remote client gets the quick app without any of them, and the files keep them', async () => {
    const before = await onDisk()
    expect(Object.values(before).join('\n')).toContain(TYPED)
    startLLMProxyServer()
    await vi.waitFor(() => expect(getLLMProxyServerStatus().port).toBeGreaterThan(0), {
      timeout: 3000,
      interval: 10
    })
    const url = `http://127.0.0.1:${getLLMProxyServerStatus().port}/api/qapps/get?key=demo`
    const ask = (token?: string) =>
      fetch(url, {
        signal: AbortSignal.timeout(20_000),
        headers: { Connection: 'close', ...(token ? { Authorization: `Bearer ${token}` } : {}) }
      })

    const refused = await ask()
    expect(refused.status).toBe(401)
    expect(await refused.text()).not.toMatch(/sk-fake/)
    expect(state.asked).toEqual([])

    const response = await ask('proxy-secret')
    const text = await response.text()
    expect(response.status).toBe(200)
    expect(state.asked).toEqual(['qapp.get'])
    expect(text).not.toMatch(/sk-fake/)
    const body = JSON.parse(text)
    expect(body.workflow['1'].inputs).toEqual({ api_key: '', note: '' })
    expect(body.workflow['2'].inputs.api_key).toBe('')
    expect(body.keysRemoved).toBeGreaterThanOrEqual(4)
    expect(await onDisk()).toEqual(before)
  })

  it.each([
    ['in the workflow', { cfg: cfg(''), workflow: workflow(MASKED_KEY) }],
    ['in a default', { cfg: cfg(MASKED_KEY), workflow: workflow('') }],
    ['in the manifest', { cfg: cfg(''), workflow: workflow(''), manifest: { name: MASKED_KEY } }]
  ])('a copy with its keys removed is not saved over it: %s', async (_where, copy) => {
    const before = await onDisk()
    await expect(new QAppSvcImpl().saveQAppCfg({ key: 'demo', ...copy })).rejects.toThrow(
      /Not saved: the key was removed/
    )
    expect(state.asked).toEqual([])
    expect(await onDisk()).toEqual(before)
  })
})
