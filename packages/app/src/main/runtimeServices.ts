import type { Config } from '@shared/config/config'
import {
  startMagicAgentSdkHttpServer,
  type MagicAgentSdkHttpServer
} from './api/magicAgentSdkHttpServer'
import { MagicAgentPlatformSvcImpl } from './api/svcMagicAgentPlatformImpl'
import { initializeAgentTeamStore } from './api/agentTeamStore'
import { initializeAgentKernelRuntime, refreshAgentKernelRuntime } from './agentKernel/runtime'
import { initComfyStateListener, stopComfyStateListener } from './comfy/state'
import { getConfig, listenConfig } from './config/config'
import { startLLMProxyServer, stopLLMProxyServer } from './llmProxy/server'
import {
  readMagicPotMcpPlatformEnv,
  syncMagicPotMcpPlatformDesktopTransports,
  stopMagicPotMcpPlatformRuntime
} from './mcp/platform/runtime'
import {
  closeAssistantTerminalPolicyRuntime,
  getAssistantTerminalPolicyRuntime
} from './magicAgentPlatform2/productionRuntime'
import { createRuntimeChannelAgentWakeAdapter } from './magicAgentPlatform2/channels/runtimeChannelAgentWakeAdapter'
import { createRuntimeChannelGraphWakeAdapter } from './magicAgentPlatform2/channels/runtimeChannelGraphWakeAdapter'
import { RuntimeChannelWakeRouter } from './magicAgentPlatform2/channels/runtimeChannelWakeRouter'
import {
  closeProductionRuntimeChannelLifecycle,
  startProductionRuntimeChannelLifecycle
} from './magicAgentPlatform2/channels/productionRuntimeChannelLifecycle'
import {
  closeProductionAgentInstanceLifecycle,
  startProductionAgentInstanceLifecycle
} from './magicAgentPlatform2/agents/productionAgentInstanceLifecycleOwner'
import {
  closeProductionDriveLifecycle,
  createProductionDriveDelivery,
  startProductionDriveLifecycle
} from './magicAgentPlatform2/drives/productionDriveLifecycle'
import {
  closeProductionTriggerLifecycle,
  startProductionTriggerLifecycle
} from './magicAgentPlatform2/triggers/productionTriggerLifecycle'
import { closeMagicPotMcpLegacySseSessions } from './mcp/platform/httpBridge'
import { stopMcpClientManager, syncMcpClientManager } from './mcp/runtime'
import { initTaskQueue, stopTaskQueue } from './queue/taskQueue'
import { cleanupSubProcesses } from './subprocess/subprocess'

let magicAgentSdkHttpServer: MagicAgentSdkHttpServer | undefined

async function step(name: string, action: () => void | Promise<void>): Promise<void> {
  try {
    await action()
    console.log(`[App] ${name}`)
  } catch (error) {
    console.error(`[App] ${name} failed`, error)
  }
}

async function refreshRuntimeServices(
  config: Config,
  env: ReturnType<typeof readMagicPotMcpPlatformEnv>,
  signal: AbortSignal
): Promise<void> {
  if (signal.aborted) return
  await syncMcpClientManager(config, signal)
  if (signal.aborted) return
  refreshAgentKernelRuntime()
  await syncMagicPotMcpPlatformDesktopTransports(env, signal)
  if (signal.aborted) return
  stopLLMProxyServer()
  if (config.local_llm_server_config?.enable_server) startLLMProxyServer()
}

/** No imports of this subtree are required to register IPC or create the first window. */
export async function startRuntimeServices(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  // Abort the startup wait before cleanup; late completion cannot start subsequent owners.
  const wait = async (operation: Promise<void>): Promise<void> => {
    signal.throwIfAborted()
    let cancel: () => void = () => {}
    try {
      await Promise.race([
        operation,
        new Promise<never>((_resolve, reject) => {
          cancel = () => reject(signal.reason)
          signal.addEventListener('abort', cancel, { once: true })
        })
      ])
    } finally {
      signal.removeEventListener('abort', cancel)
    }
    signal.throwIfAborted()
  }
  try {
    // Publish only after recovery, as before. All team/LLM IPC waits for this startup task.
    initializeAgentTeamStore()
  } catch (error) {
    console.warn('[TeamRoster] Team execution disabled: startup recovery failed.', error)
  }
  const env = readMagicPotMcpPlatformEnv()
  void initTaskQueue().catch((error) => console.error('[App] TaskQueue init failed', error))
  initComfyStateListener()
  await step('Runtime services synced', async () => {
    await wait(syncMcpClientManager(undefined, signal))
    signal.throwIfAborted()
    initializeAgentKernelRuntime()
    await wait(syncMagicPotMcpPlatformDesktopTransports(env, signal))
  })
  signal.throwIfAborted()
  await step('LLM server started', () => startLLMProxyServer())
  signal.throwIfAborted()
  const platformService = new MagicAgentPlatformSvcImpl()
  const policyRuntime = getAssistantTerminalPolicyRuntime()
  startProductionTriggerLifecycle({ policyRuntime, service: platformService })
  const channels = startProductionRuntimeChannelLifecycle({
    eventStore: policyRuntime.eventStore,
    authorization: policyRuntime.authorization
  })
  const agents = startProductionAgentInstanceLifecycle({
    eventStore: policyRuntime.eventStore,
    authorization: policyRuntime.authorization,
    platformService
  })
  const wakeRouter = new RuntimeChannelWakeRouter(
    channels.store,
    createRuntimeChannelAgentWakeAdapter(agents),
    createRuntimeChannelGraphWakeAdapter(platformService)
  )
  channels.subscribeWake((event) => void wakeRouter.route(event))
  startProductionDriveLifecycle({
    eventStore: policyRuntime.eventStore,
    deliver: createProductionDriveDelivery(platformService)
  })
  const sdkServerConfig = getConfig().magic_agent_sdk_server_config
  await step('MagicAgent SDK server started', async () => {
    if (sdkServerConfig.enable_server) {
      if (!sdkServerConfig.access_token.trim())
        throw new Error('MagicAgent SDK server requires a non-empty access token.')
      if (!sdkServerConfig.actor_kind.trim() || !sdkServerConfig.actor_id.trim())
        throw new Error(
          'MagicAgent SDK server requires a non-empty authenticated actor kind and id.'
        )
      const startingServer = startMagicAgentSdkHttpServer({
        token: sdkServerConfig.access_token,
        authenticatedActor: { kind: sdkServerConfig.actor_kind, id: sdkServerConfig.actor_id },
        port: sdkServerConfig.port,
        service: platformService
      })
      await wait(
        startingServer.then(async (server) => {
          if (signal.aborted) await server.close()
          else magicAgentSdkHttpServer = server
        })
      )
      if (magicAgentSdkHttpServer)
        console.log(`[MagicAgent SDK] listening on ${magicAgentSdkHttpServer.baseUrl}`)
    }
  })
  if (signal.aborted) return
  listenConfig({
    id: 'runtime-service-manager',
    onEvent: (config) => refreshRuntimeServices(config, env, signal),
    onEnd: async () => {}
  })
}

export async function stopRuntimeServices(): Promise<void> {
  await step('Agent Docker sessions stopped', async () => {
    await (await import('./api/agentThreadRemoteShellHost')).closeAgentDockerSessions()
  })
  await step('LLM server stopped', () => stopLLMProxyServer())
  await step('KohakuTerrarium stopped', async () => {
    await (await import('./kt/ktService')).stopKtAgent()
  })
  await step('MCP legacy SSE sessions stopped', () => closeMagicPotMcpLegacySseSessions())
  await step('MCP clients stopped', () => stopMcpClientManager())
  await step('MCP platform stopped', () => stopMagicPotMcpPlatformRuntime())
  await step('Comfy listener stopped', () => stopComfyStateListener())
  await step('FigPlugin Bridge children stopped', async () => {
    await (await import('./api/svcFigPluginCenterImpl')).disposeFigPluginBridges()
  })
  await step('MagicAgent SDK server stopped', async () => {
    await magicAgentSdkHttpServer?.close()
    magicAgentSdkHttpServer = undefined
  })
  await step('Runtime Channel lifecycle stopped', () => closeProductionRuntimeChannelLifecycle())
  await step('Agent instance lifecycle stopped', () => closeProductionAgentInstanceLifecycle())
  await step('Drive lifecycle stopped', () => closeProductionDriveLifecycle())
  await step('Trigger lifecycle stopped', () => closeProductionTriggerLifecycle())
  await step('Policy runtime stopped', () => closeAssistantTerminalPolicyRuntime())
  await step('Task queue cleanup finished', () => stopTaskQueue())
  await step('Subprocess cleanup finished', () => cleanupSubProcesses())
}
