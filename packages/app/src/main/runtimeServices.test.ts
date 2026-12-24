import { beforeEach, describe, expect, it, vi } from 'vitest'
import { startRuntimeServices, stopRuntimeServices } from './runtimeServices'

const h = vi.hoisted(() => ({
  recover: vi.fn(),
  sync: vi.fn(async () => {}),
  kernel: vi.fn(),
  llm: vi.fn(),
  llmStop: vi.fn(),
  ktStop: vi.fn(async () => {}),
  mcpLegacy: vi.fn(),
  sdk: vi.fn(),
  trigger: vi.fn(),
  config: {
    magic_agent_sdk_server_config: {
      enable_server: false,
      access_token: '',
      actor_kind: '',
      actor_id: '',
      port: 0
    }
  }
}))
vi.mock('./api/agentTeamStore', () => ({ initializeAgentTeamStore: h.recover }))
vi.mock('./api/magicAgentSdkHttpServer', () => ({ startMagicAgentSdkHttpServer: h.sdk }))
vi.mock('./api/svcMagicAgentPlatformImpl', () => ({ MagicAgentPlatformSvcImpl: class {} }))
vi.mock('./agentKernel/runtime', () => ({
  initializeAgentKernelRuntime: h.kernel,
  refreshAgentKernelRuntime: vi.fn()
}))
vi.mock('./comfy/state', () => ({
  initComfyStateListener: vi.fn(),
  stopComfyStateListener: vi.fn()
}))
vi.mock('./config/config', () => ({ getConfig: () => h.config, listenConfig: vi.fn() }))
vi.mock('./llmProxy/server', () => ({
  startLLMProxyServer: h.llm,
  stopLLMProxyServer: h.llmStop
}))
vi.mock('./mcp/platform/runtime', () => ({
  readMagicPotMcpPlatformEnv: () => ({}),
  syncMagicPotMcpPlatformDesktopTransports: vi.fn(),
  stopMagicPotMcpPlatformRuntime: vi.fn()
}))
vi.mock('./magicAgentPlatform2/productionRuntime', () => ({
  getAssistantTerminalPolicyRuntime: () => ({ eventStore: {}, authorization: {} }),
  closeAssistantTerminalPolicyRuntime: vi.fn()
}))
vi.mock('./magicAgentPlatform2/channels/runtimeChannelAgentWakeAdapter', () => ({
  createRuntimeChannelAgentWakeAdapter: vi.fn()
}))
vi.mock('./magicAgentPlatform2/channels/runtimeChannelGraphWakeAdapter', () => ({
  createRuntimeChannelGraphWakeAdapter: vi.fn()
}))
vi.mock('./magicAgentPlatform2/channels/runtimeChannelWakeRouter', () => ({
  RuntimeChannelWakeRouter: class {}
}))
vi.mock('./magicAgentPlatform2/channels/productionRuntimeChannelLifecycle', () => ({
  startProductionRuntimeChannelLifecycle: () => ({ store: {}, subscribeWake: vi.fn() }),
  closeProductionRuntimeChannelLifecycle: vi.fn()
}))
vi.mock('./magicAgentPlatform2/agents/productionAgentInstanceLifecycleOwner', () => ({
  startProductionAgentInstanceLifecycle: vi.fn(),
  closeProductionAgentInstanceLifecycle: vi.fn()
}))
vi.mock('./magicAgentPlatform2/drives/productionDriveLifecycle', () => ({
  startProductionDriveLifecycle: vi.fn(),
  createProductionDriveDelivery: vi.fn(),
  closeProductionDriveLifecycle: vi.fn()
}))
vi.mock('./magicAgentPlatform2/triggers/productionTriggerLifecycle', () => ({
  startProductionTriggerLifecycle: h.trigger,
  closeProductionTriggerLifecycle: vi.fn()
}))
vi.mock('./mcp/platform/httpBridge', () => ({
  closeMagicPotMcpLegacySseSessions: h.mcpLegacy
}))
vi.mock('./kt/ktService', () => ({ stopKtAgent: h.ktStop }))
vi.mock('./mcp/runtime', () => ({ syncMcpClientManager: h.sync, stopMcpClientManager: vi.fn() }))
vi.mock('./queue/taskQueue', () => ({
  initTaskQueue: vi.fn(async () => {}),
  stopTaskQueue: vi.fn()
}))
vi.mock('./subprocess/subprocess', () => ({ cleanupSubProcesses: vi.fn() }))
vi.mock('./api/svcFigPluginCenterImpl', () => ({ disposeFigPluginBridges: vi.fn() }))
vi.mock('./api/agentThreadRemoteShellHost', () => ({ closeAgentDockerSessions: vi.fn() }))

beforeEach(() => {
  vi.clearAllMocks()
  h.sync.mockResolvedValue()
  h.recover.mockReset()
  h.llmStop.mockReset()
  h.ktStop.mockReset().mockResolvedValue(undefined)
  h.mcpLegacy.mockReset()
  h.config.magic_agent_sdk_server_config.enable_server = false
})

describe('deferred runtime wiring', () => {
  it('recovers the roster before kernel startup, even if recovery disables team execution', async () => {
    h.recover.mockImplementationOnce(() => {
      throw new Error('roster corrupted')
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await startRuntimeServices(new AbortController().signal)
    expect(h.recover).toHaveBeenCalledOnce()
    expect(h.recover.mock.invocationCallOrder[0]).toBeLessThan(h.kernel.mock.invocationCallOrder[0])
    expect(h.trigger).toHaveBeenCalledOnce()
    await stopRuntimeServices()
    warn.mockRestore()
  })

  it('does not poison readiness when an optional SDK configuration is invalid', async () => {
    h.config.magic_agent_sdk_server_config.enable_server = true
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(startRuntimeServices(new AbortController().signal)).resolves.toBeUndefined()
    expect(h.sdk).not.toHaveBeenCalled()
    expect(log).toHaveBeenCalled()
    log.mockRestore()
  })

  it('closes an optional SDK server that binds after startup has been cancelled', async () => {
    Object.assign(h.config.magic_agent_sdk_server_config, {
      enable_server: true,
      access_token: 'test',
      actor_kind: 'service',
      actor_id: 'test'
    })
    let finish!: (server: { close(): Promise<void> }) => void
    h.sdk.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    const controller = new AbortController(),
      close = vi.fn(async () => {})
    const starting = startRuntimeServices(controller.signal)
    await vi.waitFor(() => expect(h.sdk).toHaveBeenCalledOnce())
    controller.abort()
    await starting
    finish({ close })
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce())
  })

  it('stops KohakuTerrarium after the LLM server and before later cleanup, continuing after failure', async () => {
    const order: string[] = []
    h.llmStop.mockImplementationOnce(() => {
      order.push('llm')
    })
    h.ktStop.mockImplementationOnce(async () => {
      order.push('kt')
      throw new Error('KohakuTerrarium stop failed')
    })
    h.mcpLegacy.mockImplementationOnce(() => {
      order.push('mcp')
    })
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    await stopRuntimeServices()
    expect(order).toEqual(['llm', 'kt', 'mcp'])
    expect(h.ktStop).toHaveBeenCalledOnce()
    expect(h.mcpLegacy).toHaveBeenCalledOnce()
    expect(error).toHaveBeenCalled()
    error.mockRestore()
  })

  it('cannot start new owners after quit aborts an unfinished MCP sync', async () => {
    let finish!: () => void
    h.sync.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        })
    )
    const controller = new AbortController()
    const starting = startRuntimeServices(controller.signal)
    const result = expect(starting).rejects.toMatchObject({ name: 'AbortError' })
    controller.abort()
    await result
    finish()
    await Promise.resolve()
    expect(h.kernel).not.toHaveBeenCalled()
    expect(h.llm).not.toHaveBeenCalled()
    expect(h.trigger).not.toHaveBeenCalled()
  })
})
