import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_CONFIG, type Config } from '@shared/config/config'

let currentConfig: Config
const { getQAppMock, clearSpy } = vi.hoisted(() => ({
  getQAppMock: vi.fn(),
  clearSpy: vi.fn()
}))

vi.mock('electron', () => ({ app: { getPath: vi.fn() }, net: {} }))
vi.mock('../config/config', () => ({ getConfig: () => currentConfig }))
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
vi.mock('./accessUsage', () => ({ recordLlmProxyAccessUsage: vi.fn() }))
vi.mock('../qApp/fs', () => ({
  QAppFSCli: class {
    getQApp = getQAppMock
  }
}))
vi.mock('../qApp/qAppKeys', async (importOriginal) => {
  const real = await importOriginal<typeof import('../qApp/qAppKeys')>()
  clearSpy.mockImplementation(real.clearQAppKeys)
  return { ...real, clearQAppKeys: clearSpy }
})

import { getLLMProxyServerStatus, startLLMProxyServer, stopLLMProxyServer } from './server'

const MINE = 'sk-fake-mine-9876543210'
const TYPED = 'sk-fake-typed-0123456789'
const stored = () => ({
  cfg: {
    icon: '',
    inputs: [],
    requiredModels: [{ name: 'm', url: `https://h.example.com/m?token=${TYPED}` }]
  },
  workflow: {
    '1': { class_type: 'LlmNode', inputs: { api_key: MINE, note: `key ${MINE}` } },
    '2': { class_type: 'LlmNode', inputs: { api_key: TYPED } }
  },
  manifest: { name: 'demo', version: '1.0.0', description: TYPED }
})

let origin = ''
const ask = (token?: string) =>
  fetch(`${origin}/api/qapps/get?key=demo`, {
    signal: AbortSignal.timeout(3000),
    headers: { Connection: 'close', ...(token ? { Authorization: `Bearer ${token}` } : {}) }
  })

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  getQAppMock.mockReset().mockImplementation(async () => stored())
  currentConfig = structuredClone(DEFAULT_CONFIG)
  currentConfig.local_llm_server_config = {
    ...currentConfig.local_llm_server_config,
    enable_server: true,
    bind_host: '127.0.0.1',
    port: 0,
    access_tokens: [{ id: 'client', label: 'Client', token: 'proxy-secret', resource_scope: 's' }]
  }
  currentConfig.llm_config.api_profiles = [
    { id: 'p', model_name: 'm', base_url: 'https://provider.invalid/v1', api_key: MINE }
  ]
  startLLMProxyServer()
  await vi.waitFor(
    () => {
      const status = getLLMProxyServerStatus()
      expect(status.port).toBeGreaterThan(0)
      origin = `http://127.0.0.1:${status.port}`
    },
    { timeout: 3000, interval: 10 }
  )
})

afterEach(() => {
  stopLLMProxyServer()
  vi.restoreAllMocks()
})

describe('a quick app asked for by a remote client', () => {
  it('comes without any key, and says how many were taken out', async () => {
    const response = await ask('proxy-secret')
    const text = await response.text()

    expect(response.status).toBe(200)
    expect(text).not.toContain(MINE)
    expect(text).not.toContain(TYPED)
    expect(text).not.toContain('__MAGICPOT_KEY_REMOVED__')
    const body = JSON.parse(text)
    // A field that copies a configured key is emptied whole, like the box itself.
    expect(body.workflow['1'].inputs).toEqual({ api_key: '', note: '' })
    expect(body.keysRemoved).toBeGreaterThanOrEqual(4)
    expect(body.manifest.name).toBe('demo')
  })

  it('is refused without the access token', async () => {
    const response = await ask()

    expect(response.status).toBe(401)
    expect(await response.text()).not.toContain(TYPED)
    expect(getQAppMock).not.toHaveBeenCalled()
  })

  it.each([
    ['says it could not', () => null],
    [
      'throws',
      () => {
        throw new Error(`no ${TYPED}`)
      }
    ]
  ])('is not sent when clearing it %s', async (_how, failing) => {
    clearSpy.mockImplementationOnce(failing)

    const response = await ask('proxy-secret')
    const text = await response.text()

    expect(response.status).toBe(500)
    expect(text).toContain('could not make sure the keys were removed')
    expect(text).not.toContain(MINE)
    expect(text).not.toContain(TYPED)
  })

  it('leaves what is stored on this computer as it was', async () => {
    const kept = stored()
    getQAppMock.mockResolvedValue(kept)

    await (await ask('proxy-secret')).text()

    expect(kept).toEqual(stored())
  })
})
